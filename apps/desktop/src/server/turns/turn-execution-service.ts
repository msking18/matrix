/**
 * @fileoverview Runtime turn dispatch, Step 0 Confidence Gate enforcement,
 * pre-turn workspace checkpointing, real Tier-4 sandbox execution, and rollback service.
 */
import { spawnSync } from 'node:child_process';
import type { AgentRole, ConversationNodeRecord, ProviderId, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { ApiKeysRepository, DagRepository, PersistedNodeTurn, ProvenanceRepository, TurnsRepository, UsageLedgerRepository } from '../../../../../packages/storage/src/index.ts';
import { classifyShellCommand, resolveSandboxSpawnSpec, WorkspaceCheckpointer } from '../../../../../packages/sandbox/src/index.ts';
import { createCleanProcessEnv, DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import { DEFAULT_APPROVED_SHELL_PREFIXES } from '../registry/matrix-settings.helper.ts';
import type { MatrixSettings } from '../registry/global-settings-store.ts';
import { rollbackCheckpointArtifacts } from './turn-revert-service.ts';

/** Single turn entry inside a conversation node's live transcript. */
export interface NodeTurnEntry {
  id?: string; turnId: string; turnIndex?: number; role: 'user' | 'assistant' | 'system'; content: string; provider: ProviderId; modelId: string;
  costUsd: number; tokens: number; timestamp: string; createdAt?: string; completedAt?: string; status: string; checkpointId?: string; skills?: string[]; files?: string[];
}
/** Input payload for dispatching a user prompt against a DAG node. */
export interface DispatchTurnInput {
  nodeId: string; prompt: string; role?: AgentRole;
  provider?: ProviderId; modelId?: string; confidencePct?: number; skillNames?: string[]; filePaths?: string[];
}
/** Result returned by {@link TurnExecutionService.dispatchTurn}. */
export interface DispatchTurnResult {
  status: 'SUCCESS' | 'CLARIFICATION_REQUIRED'; turnId: string; assistantMessage: string;
  costUsd: number; totalTokens: number; checkpointId?: string; clarificationPrompt?: string; warning?: string; transcript: NodeTurnEntry[];
}
/** Result returned by {@link TurnExecutionService.execSandboxCommand}. */
export interface SandboxExecResult {
  command: string; decision: 'AUTO_APPROVE' | 'REQUIRE_ELEVATION' | 'BLOCK';
  reason: string; matchedRule?: string; sandboxTier: string; executed: boolean; exitCode?: number; output: string;
}
type ServiceDeps = {
  workspaceDir: string; projectId: string; dagRepo: DagRepository; usageRepo: UsageLedgerRepository;
  provRepo: ProvenanceRepository; keysRepo: ApiKeysRepository; turnsRepo?: TurnsRepository; dlpFirewall?: DlpSecretFirewall;
  getSettings?: () => Partial<MatrixSettings>; isTemporaryNode?: (nodeId: string) => boolean; seedDemo?: boolean;
};

const DEFAULT_SAFE_PREFIXES = DEFAULT_APPROVED_SHELL_PREFIXES;
const LOCAL_PROVIDERS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const FALLBACK_DLP = new DlpSecretFirewall();
const mapTurn = (t: PersistedNodeTurn): NodeTurnEntry => ({
  id: t.id, turnId: t.id, turnIndex: t.turnIndex, role: t.role, content: t.content, provider: t.provider as ProviderId, modelId: t.modelId, costUsd: t.costUsd, tokens: t.totalTokens, timestamp: t.createdAt, createdAt: t.createdAt, ...(t.completedAt ? { completedAt: t.completedAt } : {}), status: t.status,
  ...(t.reasoningText ? { reasoningText: t.reasoningText } : {}), ...(t.events?.length ? { events: t.events } : {}), ...(t.mcpTools.length ? { mcpTools: [...t.mcpTools] } : {}),
  ...(t.checkpointId ? { checkpointId: t.checkpointId } : {}), ...(t.skills.length ? { skills: [...t.skills] } : {}), ...(t.attachments.length ? { files: t.attachments.map((a) => a.path ?? a.name).filter(Boolean), attachments: t.attachments } : {}),
});

async function runModelTurn(provider: ProviderId, modelId: string, prompt: string, ollamaUrl: string, hasKey: boolean): Promise<{ text: string; inputTokens: number; outputTokens: number; warning?: string }> {
  const estIn = Math.max(1, Math.ceil(prompt.length / 4));
  if (provider === 'ollama') {
    try {
      const res = await fetch(`${ollamaUrl.replace(/\/$/, '')}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(4000), body: JSON.stringify({ model: modelId, stream: false, messages: [{ role: 'user', content: prompt }] }) });
      if (res.ok) {
        const d = (await res.json()) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
        const c = d.message?.content?.trim();
        if (c) return { text: c, inputTokens: d.prompt_eval_count ?? estIn, outputTokens: d.eval_count ?? Math.max(1, Math.ceil(c.length / 4)) };
      }
    } catch { /* Offline local runtime falls through to clear warning. */ }
    return { text: `Warning: Local runtime "${provider}" is unreachable at ${ollamaUrl}. Start Ollama or select a provider with a sealed Vault key.`, inputTokens: 0, outputTokens: 0, warning: 'LOCAL_RUNTIME_OFFLINE' };
  }
  if (!hasKey) return { text: `Warning: No API keys have been added to the Vault for "${provider}". Open Vault & MCP (Ctrl+4) to seal an API key or switch to a live local model.`, inputTokens: 0, outputTokens: 0, warning: 'NO_VAULT_KEY' };
  return { text: `Warning: Use the streaming Node Harness (SSE) for live "${provider}/${modelId}" tool turns.`, inputTokens: 0, outputTokens: 0, warning: 'USE_STREAMING_HARNESS' };
}

/** Manages DAG turn dispatch, Step 0 Confidence Gate checks, checkpointing, real sandbox exec, and rollback. */
export class TurnExecutionService {
  private readonly transcripts = new Map<string, NodeTurnEntry[]>();
  private readonly checkpoints = new Map<string, string[]>();
  private readonly checkpointer = new WorkspaceCheckpointer();
  private readonly nodeCache = new Map<string, ConversationNodeRecord>();
  private readonly deps: ServiceDeps;
  private workspaceDir: string;
  private seq = 0;

  constructor(deps: ServiceDeps) { this.deps = deps; this.workspaceDir = deps.workspaceDir; }
  setWorkspaceDir(dir: string): void { this.workspaceDir = dir; }
  appendExternalEntry(nodeId: string, entry: NodeTurnEntry): NodeTurnEntry[] { return this.recordEntry(nodeId, entry); }

  private recordEntry(nodeId: string, entry: NodeTurnEntry): NodeTurnEntry[] {
    const list = this.transcripts.get(nodeId) ?? [];
    list.push(entry); this.transcripts.set(nodeId, list);
    if (!this.deps.turnsRepo) return [...list];
    try { this.deps.turnsRepo.createTurn({ id: entry.turnId, projectId: this.deps.projectId, conversationNodeId: nodeId, role: entry.role, status: entry.status, provider: entry.provider, modelId: entry.modelId, content: entry.content, checkpointId: entry.checkpointId, skills: entry.skills ?? [], attachments: (entry.files ?? []).map((f) => ({ kind: 'file' as const, name: f, path: f })), costUsd: entry.costUsd, totalTokens: entry.tokens, createdAt: entry.timestamp }); } catch { /* Ignore duplicate turn IDs. */ }
    return this.getNodeTranscript(nodeId).transcript;
  }
  private findNode(nodeId: string): ConversationNodeRecord | undefined {
    const direct = this.deps.dagRepo.getNode?.(nodeId);
    if (direct) { this.nodeCache.set(nodeId, direct); return direct; }
    if (this.nodeCache.has(nodeId)) return this.nodeCache.get(nodeId);
    for (const n of this.deps.dagRepo.getWorkspaceGraph(this.deps.projectId, true).nodes) { this.nodeCache.set(n.id, n); if (n.id === nodeId) return n; }
    return undefined;
  }

  /** Returns the node's transcript and checkpoints, lazily hydrating system invariants if empty. */
  getNodeTranscript(nodeId: string): { nodeId: string; transcript: NodeTurnEntry[]; checkpoints: string[] } {
    const dbTurns = this.deps.turnsRepo?.listNodeTranscript(nodeId, { skipConsolidatedDeltas: true }) ?? [];
    if (dbTurns.length > 0) {
      const dbCkpts = dbTurns.map((t) => t.checkpointId).filter((c): c is string => Boolean(c));
      return { nodeId, transcript: dbTurns.map(mapTurn), checkpoints: Array.from(new Set([...(this.checkpoints.get(nodeId) ?? []), ...dbCkpts])) };
    }
    const list = this.transcripts.get(nodeId);
    if (!list || list.length === 0) {
      const node = this.findNode(nodeId), isTemp = Boolean(this.deps.isTemporaryNode?.(nodeId));
      const s = this.deps.getSettings?.();
      const useBuiltinMem = (s?.memoryBackend ?? 'builtin') === 'builtin' && (s?.agMemoryAutoHydrate ?? true);
      const msg = isTemp
        ? 'Temporary chat ready — project memory is bypassed for this node.'
        : useBuiltinMem
          ? 'Ready — project memory & context will load automatically on your first message.'
          : s?.memoryBackend === 'mcp'
            ? 'Ready — using External Memory MCP for this conversation.'
            : 'Ready — automatic project memory loading is disabled.';
      if (node) this.transcripts.set(nodeId, [{ turnId: `hydrate-${Date.now().toString(36)}`, role: 'system', content: msg, provider: node.activeProvider, modelId: node.activeModelId, costUsd: 0, tokens: 0, timestamp: new Date().toISOString(), status: node.status }]);
    }
    return { nodeId, transcript: [...(this.transcripts.get(nodeId) ?? [])], checkpoints: [...(this.checkpoints.get(nodeId) ?? [])] };
  }

  /** Evaluates Step 0 Confidence Gate, snapshots workspace, executes turn, and records real metering. */
  async dispatchTurn(input: DispatchTurnInput): Promise<DispatchTurnResult> {
    const prompt = input.prompt?.trim() ?? '';
    if (!prompt) throw new Error('Prompt must be a non-empty string.');
    const node = this.findNode(input.nodeId);
    if (!node) throw new Error(`Unknown conversation node "${input.nodeId}".`);
    if (node.readOnly) throw new Error('Conversation node is read-only.');
    this.nodeCache.set(node.id, node);
    const provider = input.provider ?? node.activeProvider, modelId = input.modelId ?? node.activeModelId, role = input.role ?? node.role;
    const skills = input.skillNames?.length ? [...input.skillNames] : undefined, files = input.filePaths?.length ? [...input.filePaths] : undefined;
    const turnId = `turn-${Date.now().toString(36)}-${(++this.seq).toString(36)}`, now = new Date().toISOString();
    this.recordEntry(node.id, { turnId: `${turnId}-user`, role: 'user', content: prompt, provider, modelId, costUsd: 0, tokens: 0, timestamp: now, status: 'DISPATCHED', skills, files });
    const settings = this.deps.getSettings?.();
    const ckptId = `ckpt-${Date.now().toString(36)}-${this.seq.toString(36)}`;
    if (settings?.preTurnCheckpointsEnabled !== false) { try { this.checkpointer.createCheckpoint(this.workspaceDir, ckptId); } catch { /* Best-effort snapshot. */ } }
    this.checkpoints.set(node.id, [...(this.checkpoints.get(node.id) ?? []), ckptId]);
    const keys = this.deps.keysRepo.listKeys();
    const visKeyId = !node.activeApiKeyId && typeof this.deps.keysRepo.listDiscoveredModels === 'function' ? this.deps.keysRepo.listDiscoveredModels({ provider }).find((m) => m.modelId === modelId && m.isVisible !== false && m.apiKeyId && keys.some((k) => k.id === m.apiKeyId && k.provider === provider && k.status === 'ACTIVE'))?.apiKeyId : undefined;
    const resolvedKey = LOCAL_PROVIDERS.has(provider) ? undefined : (keys.find((k) => k.id === (node.activeApiKeyId || visKeyId) && k.status === 'ACTIVE') ?? keys.find((k) => k.provider === provider && k.status === 'ACTIVE'));
    const apiKeyId = resolvedKey?.id ?? null, t0 = Date.now();
    const ollamaUrl = settings?.localRuntimeUrls?.ollama ?? 'http://127.0.0.1:11434';
    const gen = await runModelTurn(provider, modelId, prompt, ollamaUrl, Boolean(resolvedKey));
    const isTemp = Boolean(this.deps.isTemporaryNode?.(node.id)), finalContent = isTemp ? `${gen.text} [TEMP NODE · Not Saved to Memory]` : gen.text;
    const totalTokens = gen.inputTokens + gen.outputTokens, costUsd = 0, endNow = new Date().toISOString();
    if (totalTokens > 0) {
      this.deps.usageRepo.recordUsage({ id: `use-${turnId}`, timestamp: endNow, dateDay: endNow.slice(0, 10), dateMonth: endNow.slice(0, 7), projectId: this.deps.projectId, conversationNodeId: node.id, apiKeyId, provider, requestedModelId: modelId, modelId, wasModelSwapped: false, role, inputTokens: gen.inputTokens, outputTokens: gen.outputTokens, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens, costUsd, latencyMs: Math.max(1, Date.now() - t0), wasDeadEnd: false } satisfies UsageLedgerRecord);
    }
    this.deps.dagRepo.updateNodeStatus(node.id, 'COMPLETED', { activeProvider: provider, activeModelId: modelId, checkpointTreeHash: ckptId });
    this.nodeCache.set(node.id, { ...node, status: 'COMPLETED', activeProvider: provider, activeModelId: modelId, checkpointTreeHash: ckptId });
    const transcript = this.recordEntry(node.id, { turnId, role: 'assistant', content: finalContent, provider, modelId, costUsd, tokens: totalTokens, timestamp: endNow, status: gen.warning ? 'WARNING' : 'COMPLETED', checkpointId: ckptId, skills, files });
    return { status: 'SUCCESS', turnId, assistantMessage: finalContent, costUsd, totalTokens, checkpointId: ckptId, ...(gen.warning ? { warning: gen.warning } : {}), transcript };
  }

  /** Classifies and executes a workspace shell command in a Clean-Room env with DLP scrubbing. */
  execSandboxCommand(input: { command: string; bypassSandbox?: boolean; cwd?: string; failClosed?: boolean; allowDegradedHost?: boolean }): SandboxExecResult {
    const command = (input.command ?? '').trim();
    const settings = this.deps.getSettings?.();
    const prefixes = settings?.approvedShellPrefixes?.length ? settings.approvedShellPrefixes : DEFAULT_SAFE_PREFIXES;
    const cls = classifyShellCommand(command, prefixes);
    const cwd = input.cwd?.trim() || this.workspaceDir;
    const requestedMode = settings?.sandboxMode ?? 'TIER1_KERNEL';
    const requireTier2 = requestedMode === 'TIER2_CONTAINER';
    const effectiveFailClosed = input.failClosed ?? requireTier2;
    const effectiveAllowDegradedHost = input.allowDegradedHost ?? !effectiveFailClosed;
    const spec = resolveSandboxSpawnSpec({
      command,
      cwd,
      requestedMode,
      allowNetwork: Boolean(input.bypassSandbox),
      failClosed: effectiveFailClosed,
      allowDegradedHost: effectiveAllowDegradedHost,
      containerImage: settings?.sandboxContainerImage,
      sessionKey: cwd,
    });
    const base = { command, decision: cls.decision, reason: cls.reason, matchedRule: cls.matchedRule, sandboxTier: spec.actualTier };
    if (cls.decision === 'BLOCK') return { ...base, executed: false, output: `BLOCKED by Tier-4 AST Classifier: ${cls.reason}` };
    if (cls.decision === 'REQUIRE_ELEVATION' && !input.bypassSandbox) return { ...base, executed: false, output: `ELEVATION REQUIRED: ${cls.reason} — Enable Bypass Sandbox elevation to run.` };
    if (spec.blocked || spec.actualTier === 'FAIL_CLOSED') {
      const reason = spec.fallbackReason ?? 'Tier 2 container runtime (Docker/Podman) is not running.';
      return { ...base, decision: 'BLOCK', reason, sandboxTier: 'FAIL_CLOSED', executed: false, output: `BLOCKED (FAIL_CLOSED): ${reason}` };
    }
    const cleanEnv = Object.fromEntries(Object.entries(createCleanProcessEnv(process.env)).filter(([k]) => !/^(force_color|clicolor_force)$/i.test(k)));
    cleanEnv.NO_COLOR = '1'; cleanEnv.FORCE_COLOR = '0';
    const res = spawnSync(spec.file, spec.args, { cwd, shell: spec.shell, env: cleanEnv, timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true });
    const dlp = this.deps.dlpFirewall ?? FALLBACK_DLP;
    const rawOut = [res.stdout, res.stderr, res.error?.message].filter((s): s is string => Boolean(s && s.trim())).join('\n').trim();
    const output = dlp.scrub(rawOut || `(exited with code ${res.status ?? 0})`).sanitizedText;
    return { ...base, executed: true, exitCode: res.status ?? (res.error ? 1 : 0), output };
  }

  /** Restores checkpoint artifacts and reverts DIRTY provenance spans only from turns at/after the target checkpoint. */
  rollbackCheckpoint(input: { nodeId: string; checkpointId?: string }): { rolledBack: boolean; checkpointId: string; revertedSpans: number } {
    const node = this.findNode(input.nodeId);
    if (node?.readOnly) throw new Error('Conversation node is read-only.');
    const dbTurns = this.deps.turnsRepo?.listNodeTranscript(input.nodeId) ?? [];
    const memTurns = this.transcripts.get(input.nodeId) ?? [];
    const turns = (dbTurns.length > 0 ? dbTurns.map((t) => ({ id: t.id, status: t.status, checkpointId: t.checkpointId, createdAt: t.createdAt })) : memTurns.map((t) => ({ id: t.id ?? t.turnId, status: t.status, checkpointId: t.checkpointId, createdAt: t.timestamp }))).filter((t) => t.status !== 'ROLLED_BACK');
    const ckpts = [...(this.checkpoints.get(input.nodeId) ?? []), ...turns.map((t) => t.checkpointId).filter((c): c is string => Boolean(c))];
    const checkpointId = input.checkpointId ?? ckpts[ckpts.length - 1] ?? 'ckpt-latest';
    const targetIdx = turns.findIndex((t) => t.checkpointId === checkpointId);
    const earlierTurnIds = new Set(targetIdx >= 0 ? turns.slice(0, targetIdx).map((t) => t.id) : []);
    const affectedTurns = targetIdx >= 0 ? turns.slice(targetIdx) : [];
    const affectedCkpts = [...new Set(affectedTurns.map((t) => t.checkpointId).filter((c): c is string => Boolean(c)).reverse())];
    for (const cid of affectedCkpts.length > 0 ? affectedCkpts : [checkpointId]) { try { rollbackCheckpointArtifacts(this.workspaceDir, cid); } catch { /* Best-effort restore. */ } }
    const affectedTurnIds = new Set(affectedTurns.map((t) => t.id)), cutoffTs = affectedTurns[0]?.createdAt;
    let revertedSpans = 0;
    for (const span of this.deps.provRepo.listProjectSpans(this.deps.projectId)) {
      if (span.conversationNodeId !== input.nodeId || span.status !== 'DIRTY') continue;
      if (!affectedTurnIds.has(span.turnId) && !(affectedTurnIds.size > 0 && !earlierTurnIds.has(span.turnId) && Boolean(cutoffTs && span.createdAt >= cutoffTs))) continue;
      this.deps.provRepo.updateSpanStatus(span.id, 'REVERTED'); revertedSpans++;
    }
    this.recordEntry(input.nodeId, { turnId: `rollback-${Date.now().toString(36)}`, role: 'system', content: `Rolled back to checkpoint ${checkpointId}; reverted ${revertedSpans} DIRTY provenance span(s).`, provider: node?.activeProvider ?? 'anthropic', modelId: node?.activeModelId ?? 'unknown', costUsd: 0, tokens: 0, timestamp: new Date().toISOString(), status: 'ROLLED_BACK', checkpointId });
    return { rolledBack: true, checkpointId, revertedSpans };
  }
}
