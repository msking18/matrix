/**
 * @fileoverview Interactive streaming Matrix CLI REPL (`matrix chat`) with DAG node branching,
 * slash commands, `@mention` parsing, inline tool approvals, turn revert, and `Ctrl+C` abort.
 */
import { createInterface } from 'node:readline/promises';
import type { FetchLike } from '../../../../packages/llm-gateway/src/index.ts';
import type { ThinkingLevel } from '../../../../packages/shared-types/src/index.ts';
import {
  createHeadlessMatrixRuntime, parsePromptMentions, revertConversationToTurn,
  type HeadlessMatrixRuntime,
} from '../../../../packages/agent-runtime/src/index.ts';
import type { CliPermissionMode, ParsedCliArgs } from './cli-args.helper.ts';
import { resolveAgentTarget, type ResolvedAgentTarget } from './agent-run.cmd.ts';
import { SUPPORTED_PROVIDERS, isValidProviderId } from './daemon-keys.cmd.ts';

/** Injectable I/O hooks for {@link runMatrixAgentRepl}. */
export interface AgentReplIo {
  stdout: (s: string) => void; stderr: (s: string) => void;
  promptLine?: (q: string) => Promise<string | null>; fetchFn?: FetchLike; ollamaBaseUrl?: string;
}

const THINKING_LEVELS = new Set<ThinkingLevel>(['auto', 'off', 'low', 'medium', 'high']);
const PERM_PRESETS = new Set<CliPermissionMode>(['read-only', 'supervised', 'autonomous']);
const REPL_HELP = 'Matrix REPL Commands:\n  /help | /model <provider> <model> | /thinking <auto|off|low|medium|high>\n  /nodes | /branch [title] | /revert [turnId] | /cost | /mcp\n  /permissions <read-only|supervised|autonomous> | /clear | /exit\nMentions: @file, @folder/, @skill:<slug>, @mcp:<serverId>';

interface ReplState { target: ResolvedAgentTarget; thinkingLevel?: ThinkingLevel; permissionMode: CliPermissionMode; sessionCostUsd: number; sessionTokens: number; activeRunId: string | null; }

async function handleSlashCommand(line: string, rt: HeadlessMatrixRuntime, st: ReplState, io: AgentReplIo): Promise<'continue' | 'exit'> {
  const [cmd, ...rest] = line.trim().split(/\s+/);
  const ws = rt.workspaceRuntime;
  if (cmd === '/exit' || cmd === '/quit') return 'exit';
  if (cmd === '/help') { io.stdout(`${REPL_HELP}\n`); return 'continue'; }
  if (cmd === '/model') {
    const [prov, ...m] = rest, modelId = m.join(' ').trim();
    if (!prov || !modelId || !isValidProviderId(prov)) { io.stderr(`Usage: /model <provider> <modelId>. Providers: ${SUPPORTED_PROVIDERS.join(', ')}\n`); return 'continue'; }
    st.target.provider = prov; st.target.modelId = modelId;
    if (st.target.mode === 'project' && ws) ws.projectGraph.updateConversationNode(ws.db, { nodeId: st.target.nodeId, provider: prov, modelId });
    else rt.globalRegistry.impromptu.update({ conversationId: st.target.nodeId, provider: prov, modelId });
    io.stdout(`Active model: ${prov}/${modelId}\n`); return 'continue';
  }
  if (cmd === '/thinking') {
    const lvl = rest[0] as ThinkingLevel | undefined;
    if (!lvl || !THINKING_LEVELS.has(lvl)) { io.stderr('Usage: /thinking <auto|off|low|medium|high>\n'); return 'continue'; }
    st.thinkingLevel = lvl; io.stdout(`Thinking level: ${lvl}\n`); return 'continue';
  }
  if (cmd === '/nodes') {
    if (st.target.mode === 'impromptu') {
      io.stdout(rt.globalRegistry.impromptu.list(false).active.map((c) => `${c.id === st.target.nodeId ? '*' : ' '} ${c.id} [${c.provider}/${c.modelId}] ${c.title}`).join('\n') + '\n');
    } else if (ws) {
      io.stdout(ws.dagRepo.getWorkspaceGraph(ws.projectId, false).nodes.map((n) => `${n.id === st.target.nodeId ? '*' : ' '} ${n.id} [${n.status}] ${n.activeProvider}/${n.activeModelId} — ${n.title}`).join('\n') + '\n');
    }
    return 'continue';
  }
  if (cmd === '/branch') {
    const title = rest.join(' ').trim() || undefined;
    if (st.target.mode === 'project' && ws) {
      const { node } = ws.projectGraph.forkConversationNode(ws.dagRepo, ws.projectId, st.target.nodeId, { title, turnsRepo: ws.turnsRepo, provider: st.target.provider, modelId: st.target.modelId });
      st.target.nodeId = node.id; io.stdout(`Branched to node ${node.id} (${node.title})\n`);
    } else {
      const conv = rt.globalRegistry.impromptu.create({ title: title ?? 'Branched Chat', provider: st.target.provider, modelId: st.target.modelId });
      st.target.nodeId = conv.id; io.stdout(`Created impromptu chat ${conv.id}\n`);
    }
    return 'continue';
  }
  if (cmd === '/revert') {
    let turnId = rest[0]?.trim();
    if (!turnId) {
      const turns = st.target.mode === 'project' && ws ? ws.turnsRepo.listNodeTranscript(st.target.nodeId) : rt.globalRegistry.impromptu.getTranscript(st.target.nodeId).transcript;
      turnId = [...turns].reverse().find((t) => t.role === 'user')?.id;
    }
    if (!turnId) { io.stderr('No user turn available to revert.\n'); return 'continue'; }
    const res = await revertConversationToTurn(
      { db: ws?.db, workspaceDir: ws?.workspaceDir, dagRepo: ws?.dagRepo, impromptuStore: rt.globalRegistry.impromptu, turnRunner: rt.runner },
      st.target.mode === 'project' ? { mode: 'project', nodeId: st.target.nodeId, targetTurnId: turnId } : { mode: 'impromptu', conversationId: st.target.nodeId, targetTurnId: turnId },
    );
    io.stdout(`Reverted ${res.revertedTurnCount} turn(s) to ${turnId}${res.restoredFiles.length ? `; restored: ${res.restoredFiles.join(', ')}` : ''}.\n`);
    return 'continue';
  }
  if (cmd === '/cost') {
    const nodeCost = st.target.mode === 'project' && ws
      ? ws.usageRepo.listUsageByProject(ws.projectId).filter((u) => u.conversationNodeId === st.target.nodeId).reduce((s, u) => s + u.costUsd, 0)
      : (rt.globalRegistry.impromptu.get(st.target.nodeId)?.totalCostUsd ?? 0);
    io.stdout(`Session: ${st.sessionTokens} tok · $${st.sessionCostUsd.toFixed(4)} | Node (${st.target.nodeId}): $${nodeCost.toFixed(4)}\n`);
    return 'continue';
  }
  if (cmd === '/mcp') {
    const servers = rt.mcpRegistry.listCatalog();
    io.stdout(servers.length ? servers.map((s) => `${s.serverId} [${s.scope}/${s.transport}] ${s.enabled ? 'enabled' : 'disabled'} (${s.pinnedTools.length} tools)`).join('\n') + '\n' : '(no MCP servers configured)\n');
    return 'continue';
  }
  if (cmd === '/permissions') {
    const preset = rest[0] as CliPermissionMode | undefined;
    if (!preset || !PERM_PRESETS.has(preset)) { io.stderr('Usage: /permissions <read-only|supervised|autonomous>\n'); return 'continue'; }
    st.permissionMode = preset;
    if (st.target.mode === 'project' && ws) ws.workspaceSettingsStore.updateSettings({ preset });
    io.stdout(`Permissions set to: ${preset}\n`); return 'continue';
  }
  if (cmd === '/clear') {
    if (st.target.mode === 'project' && ws) {
      const { node } = ws.projectGraph.createConversationNode(ws.dagRepo, ws.projectId, { title: 'CLI Chat', provider: st.target.provider, modelId: st.target.modelId });
      st.target.nodeId = node.id;
    } else {
      st.target.nodeId = rt.globalRegistry.impromptu.create({ title: 'CLI Impromptu Chat', provider: st.target.provider, modelId: st.target.modelId }).id;
    }
    io.stdout(`Started fresh session: ${st.target.nodeId}\n`); return 'continue';
  }
  io.stderr(`Unknown command "${cmd}". Type /help for available commands.\n`);
  return 'continue';
}

/** Runs an interactive streaming Matrix CLI REPL (`matrix chat`) with DAG persistence and tool approvals. */
export async function runMatrixAgentRepl(parsed: ParsedCliArgs, io: AgentReplIo): Promise<number> {
  const permissionMode: CliPermissionMode = parsed.permissionMode ?? (parsed.readOnly ? 'read-only' : parsed.yes ? 'autonomous' : 'supervised');
  const runtime = createHeadlessMatrixRuntime({
    workspaceDir: parsed.cwd, globalDir: parsed.globalDir, impromptu: parsed.impromptu,
    permissionMode, allowedTools: parsed.allowedTools, maxSteps: parsed.maxSteps,
    fetchFn: io.fetchFn, ollamaBaseUrl: io.ollamaBaseUrl,
  });
  const rl = io.promptLine ? null : createInterface({ input: process.stdin, output: process.stderr });
  const ask = async (q: string): Promise<string | null> => (io.promptLine ? io.promptLine(q) : rl!.question(q).catch(() => null));
  const state: ReplState = {
    target: resolveAgentTarget(runtime, parsed, 'CLI Chat'), thinkingLevel: parsed.thinkingLevel,
    permissionMode, sessionCostUsd: 0, sessionTokens: 0, activeRunId: null,
  };
  const onSigint = (): void => { if (state.activeRunId) { runtime.runner.abortRun(state.activeRunId); io.stderr('\n[matrix] Aborting active turn...\n'); } };
  process.on('SIGINT', onSigint);
  try {
    io.stdout(`Matrix REPL (${state.target.mode}:${state.target.nodeId}) · ${state.target.provider}/${state.target.modelId} · /help for commands\n`);
    while (true) {
      const raw = await ask('matrix> ');
      if (raw === null) break;
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('/')) {
        try { if ((await handleSlashCommand(line, runtime, state, io)) === 'exit') break; }
        catch (err) { io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`); }
        continue;
      }
      const m = parsePromptMentions(line, parsed.impromptu ? undefined : parsed.cwd);
      const started = await runtime.runner.startTurn({
        mode: state.target.mode, ...(state.target.mode === 'project' ? { nodeId: state.target.nodeId } : { conversationId: state.target.nodeId }),
        prompt: m.cleanPrompt || line, provider: state.target.provider, modelId: state.target.modelId,
        ...(state.thinkingLevel ? { thinkingLevel: state.thinkingLevel } : {}), ...(parsed.noConfidenceGate ? { confidencePct: 100, disableConfidenceGate: true } : {}),
        ...(m.filePaths.length ? { filePaths: m.filePaths } : {}), ...(m.folderPaths.length ? { folderPaths: m.folderPaths } : {}),
        ...(m.skillNames.length ? { skillNames: m.skillNames } : {}), ...(m.mcpServerIds.length ? { mcpServerIds: m.mcpServerIds } : {}),
      });
      if (started.status !== 'STARTED' || !started.runId) { io.stdout(`${started.clarificationPrompt ?? 'Paused by confidence gate.'}\n`); continue; }
      state.activeRunId = started.runId;
      let approvalChain = Promise.resolve(), streamed = false, lastChar = '';
      await new Promise<void>((resolveDone) => {
        const unsub = runtime.runner.subscribe(started.runId!, (evt) => {
          if (evt.eventType === 'status' && evt.payload.state === 'TOOL_APPROVAL_REQUIRED') {
            const aid = String(evt.payload.approvalId ?? ''), tName = String(evt.payload.toolName ?? ''), cap = String(evt.payload.capability ?? ''), prev = String(evt.payload.targetPreview ?? '');
            if (state.permissionMode === 'autonomous') runtime.approvalBroker.resolveApproval(aid, { approved: true, alwaysAllow: true });
            else if (state.permissionMode === 'read-only') runtime.approvalBroker.resolveApproval(aid, { approved: false, reason: 'Denied by read-only mode.' });
            else approvalChain = approvalChain.then(async () => {
              const ans = (await ask(`\n[approval] ${tName} (${cap}): ${prev}\n  [y] Allow Once / [a] Always Allow / [n] Deny > `))?.trim().toLowerCase() ?? 'n';
              const ok = ans === 'y' || ans === 'yes' || ans === 'a' || ans === 'always';
              runtime.approvalBroker.resolveApproval(aid, { approved: ok, ...(ans === 'a' || ans === 'always' ? { alwaysAllow: true } : {}), ...(!ok ? { reason: 'Denied by user.' } : {}) });
            });
          } else if (evt.eventType === 'thought_delta' && parsed.showThinking && typeof evt.payload.text === 'string') io.stderr(evt.payload.text);
          else if (evt.eventType === 'assistant_delta' && typeof evt.payload.text === 'string') { streamed = true; lastChar = evt.payload.text.slice(-1); io.stdout(evt.payload.text); }
          else if (evt.eventType === 'tool_diff' && typeof evt.payload.diffText === 'string') io.stderr(`\n[diff] ${String(evt.payload.filePath ?? '')}\n${evt.payload.diffText}\n`);
          else if (evt.eventType === 'turn_completed' || evt.eventType === 'turn_error' || evt.eventType === 'turn_aborted') {
            if (streamed && lastChar !== '\n') io.stdout('\n');
            if (evt.eventType === 'turn_error') io.stderr(`Error: ${String(evt.payload.error ?? 'Turn failed.')}\n`);
            const c = Number(evt.payload.costUsd ?? 0), t = Number(evt.payload.totalTokens ?? 0);
            state.sessionCostUsd += c; state.sessionTokens += t;
            io.stderr(`[matrix] ${String(evt.payload.status ?? evt.eventType)} · ${t} tok · $${c.toFixed(4)}\n`);
            unsub?.(); resolveDone();
          }
        });
        if (!unsub) resolveDone();
      });
      await approvalChain; state.activeRunId = null;
    }
    return 0;
  } finally { process.off('SIGINT', onSigint); rl?.close(); runtime.close(); }
}
