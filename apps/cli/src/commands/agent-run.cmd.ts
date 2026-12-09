/**
 * @fileoverview Headless Matrix CLI agent runner (`matrix -p` / `--output-format text|json|stream-json`)
 * supporting stdin piping, DAG session continuity (`--continue`/`--resume`/`--fork`), and CI guardrails.
 */
import type { FetchLike } from '../../../../packages/llm-gateway/src/index.ts';
import type { ProviderId } from '../../../../packages/shared-types/src/index.ts';
import {
  createHeadlessMatrixRuntime, parsePromptMentions,
  type HeadlessMatrixRuntime, type RunEventListener,
} from '../../../../packages/agent-runtime/src/index.ts';
import type { CliPermissionMode, ParsedCliArgs } from './cli-args.helper.ts';

type TurnStreamEvent = Parameters<RunEventListener>[0];

/** Injectable I/O and transport hooks for {@link runMatrixAgentHeadless}. */
export interface AgentRunIo { stdout: (s: string) => void; stderr: (s: string) => void; stdinText?: string; fetchFn?: FetchLike; ollamaBaseUrl?: string; }
/** Resolved execution target (project DAG node or global impromptu conversation). */
export interface ResolvedAgentTarget { mode: 'project' | 'impromptu'; nodeId: string; provider: ProviderId; modelId: string; }

const dedupe = (items: string[]): string[] => Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)));

/** Resolves or creates the target DAG node or impromptu conversation based on session continuity flags. */
export function resolveAgentTarget(runtime: HeadlessMatrixRuntime, parsed: ParsedCliArgs, titleHint: string): ResolvedAgentTarget {
  const orch = runtime.globalRegistry.settings.getGlobalSettings().orchestration?.orchestrator;
  const fallbackProvider: ProviderId = parsed.provider ?? orch?.provider ?? 'gemini';
  const fallbackModel = parsed.modelId?.trim() || orch?.modelId?.trim() || 'gemini-2.5-pro';
  const cleanTitle = titleHint.replace(/\s+/g, ' ').trim().slice(0, 64) || 'CLI Session';

  if (parsed.impromptu) {
    const store = runtime.globalRegistry.impromptu;
    if (parsed.resumeNodeId) {
      const conv = store.get(parsed.resumeNodeId);
      if (!conv) throw new Error(`Impromptu conversation "${parsed.resumeNodeId}" not found.`);
      return { mode: 'impromptu', nodeId: conv.id, provider: parsed.provider ?? conv.provider, modelId: parsed.modelId ?? conv.modelId };
    }
    const active = (parsed.continueLatest ? store.list(false).active[0] : undefined)
      ?? store.create({ title: cleanTitle, provider: fallbackProvider, modelId: fallbackModel });
    return { mode: 'impromptu', nodeId: active.id, provider: parsed.provider ?? active.provider, modelId: parsed.modelId ?? active.modelId };
  }

  const ws = runtime.workspaceRuntime;
  if (!ws) throw new Error('Workspace runtime unavailable in project mode.');
  if (parsed.forkNodeId) {
    const { node } = ws.projectGraph.forkConversationNode(ws.dagRepo, ws.projectId, parsed.forkNodeId, {
      turnsRepo: ws.turnsRepo, provider: parsed.provider, modelId: parsed.modelId,
    });
    return { mode: 'project', nodeId: node.id, provider: node.activeProvider, modelId: node.activeModelId };
  }
  if (parsed.resumeNodeId) {
    const node = ws.dagRepo.getNode?.(parsed.resumeNodeId) ?? ws.dagRepo.getWorkspaceGraph(ws.projectId, true).nodes.find((n) => n.id === parsed.resumeNodeId);
    if (!node) throw new Error(`Conversation node "${parsed.resumeNodeId}" not found.`);
    return { mode: 'project', nodeId: node.id, provider: parsed.provider ?? node.activeProvider, modelId: parsed.modelId ?? node.activeModelId };
  }
  if (parsed.continueLatest) {
    const latest = ws.dagRepo.getWorkspaceGraph(ws.projectId, false).nodes
      .filter((n) => !n.archivedAt && !n.readOnly)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (latest) return { mode: 'project', nodeId: latest.id, provider: parsed.provider ?? latest.activeProvider, modelId: parsed.modelId ?? latest.activeModelId };
  }
  const { node } = ws.projectGraph.createConversationNode(ws.dagRepo, ws.projectId, {
    title: cleanTitle, provider: fallbackProvider, modelId: fallbackModel,
  });
  return { mode: 'project', nodeId: node.id, provider: node.activeProvider, modelId: node.activeModelId };
}

function composePrompt(parsed: ParsedCliArgs, stdinText?: string): string {
  const base = (parsed.printPrompt !== undefined ? parsed.printPrompt : parsed.positionals.join(' ')).trim();
  const piped = stdinText?.trim() ?? '';
  if (base && piped) return `${base}\n\n<stdin>\n${piped}\n</stdin>`;
  return piped ? `<stdin>\n${piped}\n</stdin>` : base;
}

function handleHeadlessApproval(rt: HeadlessMatrixRuntime, evt: TurnStreamEvent, mode: CliPermissionMode, allowed: Set<string>, yes: boolean): void {
  const aid = String(evt.payload.approvalId ?? '');
  if (!aid) return;
  const tName = String(evt.payload.toolName ?? ''), cap = String(evt.payload.capability ?? '');
  if (mode === 'read-only') rt.approvalBroker.resolveApproval(aid, { approved: false, reason: 'Denied by headless read-only mode.' });
  else if (mode === 'autonomous' || yes || allowed.has(tName) || allowed.has(cap)) rt.approvalBroker.resolveApproval(aid, { approved: true, alwaysAllow: mode === 'autonomous' || yes });
  else rt.approvalBroker.resolveApproval(aid, { approved: false, reason: 'Headless mode requires --yes or --allow-tool for approval-gated tools.' });
}

/** Runs a single headless Matrix agent turn with streaming output, JSON reporting, and budget/CI guardrails. */
export async function runMatrixAgentHeadless(parsed: ParsedCliArgs, io: AgentRunIo): Promise<number> {
  const prompt = composePrompt(parsed, io.stdinText);
  if (!prompt) { io.stderr('Error: Empty prompt. Provide text with -p "<prompt>" or pipe content via stdin.\n'); return 1; }
  const permissionMode: CliPermissionMode = parsed.permissionMode ?? (parsed.readOnly ? 'read-only' : parsed.yes ? 'autonomous' : 'supervised');
  const format = parsed.outputFormat === 'text' && parsed.json ? 'json' : parsed.outputFormat;
  const allowedSet = new Set(parsed.allowedTools.map((t) => t.trim()).filter(Boolean));
  const runtime = createHeadlessMatrixRuntime({
    workspaceDir: parsed.cwd, globalDir: parsed.globalDir, impromptu: parsed.impromptu,
    permissionMode, allowedTools: parsed.allowedTools, maxSteps: parsed.maxSteps,
    fetchFn: io.fetchFn, ollamaBaseUrl: io.ollamaBaseUrl,
  });

  try {
    const target = resolveAgentTarget(runtime, parsed, prompt);
    const mentions = parsePromptMentions(prompt, parsed.impromptu ? undefined : parsed.cwd);
    const filePaths = dedupe([...mentions.filePaths, ...parsed.files]);
    const folderPaths = dedupe([...mentions.folderPaths, ...parsed.dirs]);
    const started = await runtime.runner.startTurn({
      mode: target.mode, ...(target.mode === 'project' ? { nodeId: target.nodeId } : { conversationId: target.nodeId }),
      prompt: mentions.cleanPrompt || prompt, provider: target.provider, modelId: target.modelId,
      ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}), ...(parsed.noConfidenceGate ? { confidencePct: 100, disableConfidenceGate: true } : {}),
      ...(filePaths.length ? { filePaths } : {}), ...(folderPaths.length ? { folderPaths } : {}),
      ...(mentions.skillNames.length ? { skillNames: mentions.skillNames } : {}), ...(mentions.mcpServerIds.length ? { mcpServerIds: mentions.mcpServerIds } : {}),
    });

    if (started.status !== 'STARTED' || !started.runId) {
      const msg = started.clarificationPrompt ?? 'Turn paused by Step 0 Confidence Gate.';
      if (format === 'json') io.stdout(`${JSON.stringify({ ok: false, status: started.status, nodeId: target.nodeId, turnId: started.turnId, provider: target.provider, modelId: target.modelId, content: msg, reasoningText: '', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, costUsd: 0 })}\n`);
      else if (format === 'stream-json') io.stdout(`${JSON.stringify({ eventType: 'status', status: started.status, turnId: started.turnId, message: msg })}\n`);
      else io.stdout(`${msg}\n`);
      return 1;
    }

    const toolCalls: Array<{ toolName: string; callId?: string; ok?: boolean; editedFile?: string }> = [];
    let content = '', reasoningText = '', finalStatus = 'COMPLETED', resolvedModel = target.modelId, errorMsg = '';
    let costUsd = 0, usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, streamedText = false, budgetExceeded = false;
    const runId = started.runId;

    await new Promise<void>((resolveDone) => {
      const unsub = runtime.runner.subscribe(runId, (evt) => {
        if (evt.eventType === 'status' && evt.payload.state === 'TOOL_APPROVAL_REQUIRED') handleHeadlessApproval(runtime, evt, permissionMode, allowedSet, parsed.yes);
        if (typeof evt.payload.costUsd === 'number' && parsed.maxBudgetUsd !== undefined && evt.payload.costUsd > parsed.maxBudgetUsd) { budgetExceeded = true; runtime.runner.abortRun(runId); }
        if (format === 'stream-json') io.stdout(`${JSON.stringify(evt)}\n`);
        if (evt.eventType === 'thought_delta' && typeof evt.payload.text === 'string') {
          reasoningText += evt.payload.text;
          if (format === 'text' && parsed.showThinking) io.stderr(evt.payload.text);
        } else if (evt.eventType === 'assistant_delta' && typeof evt.payload.text === 'string') {
          content += evt.payload.text; streamedText = true;
          if (format === 'text') io.stdout(evt.payload.text);
        } else if (evt.eventType === 'tool_diff' && format === 'text' && typeof evt.payload.diffText === 'string') {
          io.stderr(`\n[diff] ${String(evt.payload.filePath ?? '')}\n${evt.payload.diffText}\n`);
        } else if (evt.eventType === 'tool_result') {
          toolCalls.push({ toolName: String(evt.payload.toolName ?? evt.toolName ?? ''), callId: typeof evt.payload.callId === 'string' ? evt.payload.callId : undefined, ok: Boolean(evt.payload.ok), ...(typeof evt.payload.editedFile === 'string' ? { editedFile: evt.payload.editedFile } : {}) });
        } else if (evt.eventType === 'turn_completed' || evt.eventType === 'turn_error' || evt.eventType === 'turn_aborted') {
          finalStatus = String(evt.payload.status ?? (evt.eventType === 'turn_completed' ? 'COMPLETED' : evt.eventType === 'turn_aborted' ? 'ABORTED' : 'FAILED'));
          if (typeof evt.payload.content === 'string' && evt.payload.content.length > content.length) content = evt.payload.content;
          if (typeof evt.payload.reasoningText === 'string' && evt.payload.reasoningText.length > reasoningText.length) reasoningText = evt.payload.reasoningText;
          if (typeof evt.payload.resolvedModelId === 'string') resolvedModel = evt.payload.resolvedModelId;
          if (typeof evt.payload.error === 'string') errorMsg = evt.payload.error;
          costUsd = Number(evt.payload.costUsd ?? 0);
          usage = { inputTokens: Number(evt.payload.inputTokens ?? 0), outputTokens: Number(evt.payload.outputTokens ?? 0), totalTokens: Number(evt.payload.totalTokens ?? 0) };
          if (parsed.maxBudgetUsd !== undefined && costUsd > parsed.maxBudgetUsd) { budgetExceeded = true; runtime.runner.abortRun(runId); }
          unsub?.(); resolveDone();
        }
      });
      if (!unsub) resolveDone();
    });

    const ok = finalStatus === 'COMPLETED' && !budgetExceeded;
    if (format === 'json') {
      io.stdout(`${JSON.stringify({ ok, status: budgetExceeded ? 'BUDGET_EXCEEDED' : finalStatus, nodeId: target.nodeId, turnId: started.turnId, provider: target.provider, modelId: resolvedModel, content, reasoningText, toolCalls, usage, costUsd, ...(errorMsg ? { error: errorMsg } : {}) })}\n`);
    } else if (format === 'text') {
      if (streamedText && !content.endsWith('\n')) io.stdout('\n');
      else if (!streamedText && content) io.stdout(`${content}\n`);
      if (errorMsg) io.stderr(`Error: ${errorMsg}\n`);
      if (budgetExceeded) io.stderr(`Error: Turn cost $${costUsd.toFixed(4)} exceeded --max-budget-usd $${parsed.maxBudgetUsd!.toFixed(4)}.\n`);
      io.stderr(`[matrix] ${budgetExceeded ? 'BUDGET_EXCEEDED' : finalStatus} · node=${target.nodeId} · ${target.provider}/${resolvedModel} · ${usage.totalTokens} tok · $${costUsd.toFixed(4)}\n`);
    }
    return ok ? 0 : 1;
  } finally { runtime.close(); }
}
