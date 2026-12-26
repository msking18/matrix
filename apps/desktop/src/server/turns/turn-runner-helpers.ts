/**
 * @fileoverview Helper utilities for `AgentTurnRunner`: step-boundary markdown separation,
 * Step 0 Clarification detection, workspace tool authorization, forced sub-agent synthesis,
 * and serialized `2b` -> `2a` parent continuation queue.
 */
import type { ChatMessage, LLMProviderAdapter, NormalizedToolCall, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import { AnthropicAdapter, GeminiAdapter, isOpenAICompatProvider, OpenAIAdapter, OpenAICompatAdapter, OpenRouterAdapter, UnifiedLocalAdapter, type FetchLike, type LocalRuntimeId } from '../../../../../packages/llm-gateway/src/index.ts';
import type { ApiKeysRepository } from '../../../../../packages/storage/src/index.ts';
import type { VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import type { TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import {
  formatFallbackAckMarkdown,
  type SubAgentCompletionReceipt,
} from '../subagents/subagent-completion.helper.ts';
import type { ToolApprovalBroker, ToolCapability } from './guards/tool-approval-broker.ts';
import type { WorkspaceSettings } from '../workspace/workspace-settings-store.ts';
import { createProjectFolderAuthorizer } from './guards/folder-permission.helper.ts';
import { getMcpApprovalKey, type McpToolAuthMeta } from './guards/mcp-approval-policy.helper.ts';
import { buildStepWireMessages } from './context/context-compactor.helper.ts';
export { NodeContinuationQueue, enqueueSubAgentContinuations, type ContinuationFollowUp, type EnqueueSubAgentContinuationsParams } from './turn-continuation-queue.ts';

/** Ensures multi-step assistant text or thoughts don't glue headings onto prior sentences. */
export function ensureStepSeparator(
  buf: string,
  emit: (eventType: TurnStreamEventType, payload: Record<string, unknown>) => void,
  eventType: 'assistant_delta' | 'thought_delta',
): string {
  if (!buf || buf.endsWith('\n\n')) return '';
  const sep = buf.endsWith('\n') ? '\n' : '\n\n';
  emit(eventType, { text: sep });
  return sep;
}

/** Returns true if an assistant response begins with the Step 0 `CLARIFICATION_REQUIRED:` marker. */
export function isClarificationGateResponse(text: string): boolean {
  return /^\s*CLARIFICATION_REQUIRED\s*:/i.test(text);
}

function summarizeCallTarget(call: NormalizedToolCall, meta?: McpToolAuthMeta): string {
  if (meta?.targetPreview) return meta.targetPreview.slice(0, 220);
  const a = call.arguments ?? {};
  if (call.name === 'call_mcp_tool' && a.serverId && a.toolName) return `${String(a.serverId)}::${String(a.toolName)}`.slice(0, 220);
  return String(a.filePath ?? a.path ?? a.command ?? a.task ?? a.query ?? call.name).slice(0, 200);
}

/** Creates a `ToolExecContext.authorizeTool` callback enforcing `WorkspaceSettings` + blanket folder `ToolApprovalBroker`. */
export function createToolAuthorizer(params: {
  runId: string; nodeId: string; workspaceId?: string; workspaceDir?: string; scratchDir?: string;
  workspaceSettings?: WorkspaceSettings | null; getWorkspaceSettings?: () => WorkspaceSettings | null;
  approvalBroker: ToolApprovalBroker; signal: AbortSignal; emitStatus: (payload: Record<string, unknown>) => void;
  approvedMcpTools?: Set<string>;
}) {
  const { runId, nodeId, workspaceId, workspaceDir, scratchDir, workspaceSettings, getWorkspaceSettings, approvalBroker, signal, emitStatus } = params;
  const sessionMcpTools = params.approvedMcpTools ?? new Set<string>();
  const folderAuth = workspaceDir
    ? createProjectFolderAuthorizer({ runId, nodeId, workspaceId, workspaceRoot: workspaceDir, scratchDir, workspaceSettings: getWorkspaceSettings?.() ?? workspaceSettings, getWorkspaceSettings, approvalBroker, signal, emitStatus, approvedMcpTools: sessionMcpTools })
    : null;
  return async (capability: ToolCapability, call: NormalizedToolCall, meta?: McpToolAuthMeta): Promise<{ allowed: boolean; approvedElevation?: boolean; extraExternalFolder?: string; reason?: string }> => {
    const live = getWorkspaceSettings?.() ?? workspaceSettings;
    const mode = live?.permissions?.[capability] ?? 'allow';
    if (mode === 'deny') return { allowed: false, reason: `Permission denied: "${capability}" is set to Deny in Workspace Settings.` };
    if (folderAuth) return folderAuth(capability, call, meta);
    const mcpKey = getMcpApprovalKey(meta);
    if (mcpKey && sessionMcpTools.has(mcpKey)) return { allowed: true };
    if (mode === 'allow' && !meta?.mcpApprovalRequired) return { allowed: true };
    const { approval, decision } = approvalBroker.requestApproval({ ...(workspaceId ? { workspaceId } : {}), runId, nodeId, capability, toolName: call.name, targetPreview: summarizeCallTarget(call, meta), interactive: true, signal });
    emitStatus({ state: 'TOOL_APPROVAL_REQUIRED', ...approval });
    const res = await decision;
    emitStatus({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: res.approved, alwaysAllow: Boolean(res.alwaysAllow), reason: res.reason });
    if (!res.approved) return { allowed: false, reason: res.reason || `User denied "${call.name}" (${capability}).` };
    if (res.alwaysAllow && mcpKey) sessionMcpTools.add(mcpKey);
    return { allowed: true, approvedElevation: capability === 'terminalExec' };
  };
}

/** Runs 1 bounded no-tools synthesis turn if a parent turn invoked sub-agents and produced empty text. */
export async function runForcedSubAgentSynthesis(params: {
  adapter?: LLMProviderAdapter;
  apiKeyId: string | null;
  modelId: string;
  role: 'planner' | 'coder' | 'reviewer';
  messages: ChatMessage[];
  receipts: SubAgentCompletionReceipt[];
  signal: AbortSignal;
  scrub: (s: string) => string;
  onText: (chunk: string) => void;
  onUsage: (u: { inTok: number; outTok: number; cRead: number; cWrite: number; rTok: number; totalTok: number; cost: number; resolvedModel?: string }) => void;
}): Promise<string> {
  let out = '';
  if (params.adapter?.chatStream && !params.signal.aborted) {
    try {
      const synthMessages: ChatMessage[] = [
        ...params.messages,
        { role: 'user', content: 'Summarize the sub-agent completion results above, note any issues or edited files, and state the next step concisely.' },
      ];
      for await (const c of params.adapter.chatStream({ modelId: params.modelId, role: params.role, messages: buildStepWireMessages(synthMessages), thinkingLevel: 'off' }, params.apiKeyId, params.signal)) {
        if (c.type === 'text' && c.text) { const t = params.scrub(c.text); out += t; params.onText(t); }
        else if (c.type === 'usage' && c.usage) {
          params.onUsage({ inTok: c.usage.inputTokens, outTok: c.usage.outputTokens, cRead: c.usage.cachedReadTokens, cWrite: c.usage.cachedWriteTokens, rTok: c.usage.reasoningTokens, totalTok: c.usage.totalTokens, cost: c.usage.exactCostUsd, resolvedModel: c.usage.resolvedModelId });
        }
      }
    } catch { /* fall through to deterministic fallback */ }
  }
  if (!out.trim()) {
    out = formatFallbackAckMarkdown(params.receipts);
    params.onText(out);
  }
  return out;
}

/** Runs 1 bounded no-tools wrap-up turn when `maxSteps` is exhausted mid-task so the turn never completes blank. */
export async function runMaxStepsWrapUp(params: {
  adapter?: LLMProviderAdapter; apiKeyId: string | null; modelId: string; role: 'planner' | 'coder' | 'reviewer';
  messages: ChatMessage[]; maxSteps: number; signal: AbortSignal; scrub: (s: string) => string;
  onText: (chunk: string) => void;
  onUsage: (u: { inTok: number; outTok: number; cRead: number; cWrite: number; rTok: number; totalTok: number; cost: number; resolvedModel?: string }) => void;
}): Promise<string> {
  let out = '';
  if (params.adapter?.chatStream && !params.signal.aborted) {
    try {
      const wrapMsgs: ChatMessage[] = [
        ...params.messages,
        { role: 'user', content: `You reached the maximum autonomous tool-step limit (${params.maxSteps}) for this turn. Concisely summarize what you completed, any files modified, and what remains so the user can reply "continue" to resume.` },
      ];
      for await (const c of params.adapter.chatStream({ modelId: params.modelId, role: params.role, messages: buildStepWireMessages(wrapMsgs), thinkingLevel: 'off' }, params.apiKeyId, params.signal)) {
        if (c.type === 'text' && c.text) { const t = params.scrub(c.text); out += t; params.onText(t); }
        else if (c.type === 'usage' && c.usage) params.onUsage({ inTok: c.usage.inputTokens, outTok: c.usage.outputTokens, cRead: c.usage.cachedReadTokens, cWrite: c.usage.cachedWriteTokens, rTok: c.usage.reasoningTokens, totalTok: c.usage.totalTokens, cost: c.usage.exactCostUsd, resolvedModel: c.usage.resolvedModelId });
      }
    } catch { /* fall through to deterministic notice */ }
  }
  if (!out.trim()) {
    out = `Reached the autonomous tool-step limit (${params.maxSteps} steps) before finishing. Reply **\`continue\`** to resume from the latest edits, or increase **Max Autonomous Tool Steps** in Settings.`;
    params.onText(out);
  }
  return out;
}

/** Extracts a `SubAgentCompletionReceipt` from a `spawn_subagent` / `check_subagent` tool output string. */
export function parseReceiptFromToolOutput(output: string, fallbackNodeId: string, batchId: string): SubAgentCompletionReceipt | null {
  try {
    const p = JSON.parse(output) as { receipt?: SubAgentCompletionReceipt; subagentId?: string; status?: string; role?: string; editedFiles?: string[]; summary?: string; issuesDetected?: string[] };
    if (p.receipt) return p.receipt;
    if (!p.subagentId) return null;
    return {
      subagentId: p.subagentId, parentNodeId: fallbackNodeId, batchId, role: p.role || 'subagent', task: '',
      status: (p.status as SubAgentCompletionReceipt['status']) || 'COMPLETED', ok: p.status === 'COMPLETED',
      editedFiles: p.editedFiles || [], stepsExecuted: 1, summaryExcerpt: p.summary || '',
      issuesDetected: p.issuesDetected || [], completedAt: new Date().toISOString(),
    };
  } catch { return null; }
}

const LOCAL_PROVIDERS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const LOCAL_PROBES: Record<LocalRuntimeId, string> = { ollama: 'http://127.0.0.1:11434/api/tags', 'lm-studio': 'http://127.0.0.1:1234/api/v0/models', 'llama-cpp': 'http://127.0.0.1:9931/v1/models', vllm: 'http://127.0.0.1:8000/v1/models' };

/** Resolves a cloud or local LLM provider adapter for `AgentTurnRunner`. */
export async function resolveRunnerAdapter(params: {
  provider: ProviderId; keysRepo: ApiKeysRepository; enclave: VaultEnclave;
  localRuntimeUrls?: Record<string, string>; ollamaBaseUrl?: string; fetchFn?: FetchLike; activeApiKeyId?: string | null; modelId?: string;
}): Promise<{ adapter?: LLMProviderAdapter; apiKeyId: string | null; isFreeTier?: boolean; fallbackReason?: string }> {
  const fetchFn = params.fetchFn ?? fetch, urls = params.localRuntimeUrls;
  if (LOCAL_PROVIDERS.has(params.provider)) {
    const base = (params.provider === 'ollama' ? (params.ollamaBaseUrl ?? urls?.ollama ?? 'http://127.0.0.1:11434') : (urls?.[params.provider] ?? LOCAL_PROBES[params.provider].replace(/\/(api\/tags|api\/v0\/models|v1\/models)$/, ''))).replace(/\/$/, '');
    const url = params.provider === 'ollama' ? `${base}/api/tags` : params.provider === 'lm-studio' ? `${base}/api/v0/models` : `${base}/v1/models`;
    try { if ((await fetchFn(url, { method: 'GET', signal: AbortSignal.timeout(700) })).ok) return { adapter: new UnifiedLocalAdapter({ runtime: params.provider, baseUrl: base, fetchFn }), apiKeyId: null }; } catch { /* offline */ }
    if (params.provider === 'llama-cpp' && base === 'http://127.0.0.1:9931') {
      try { if ((await fetchFn('http://127.0.0.1:8080/v1/models', { method: 'GET', signal: AbortSignal.timeout(700) })).ok) return { adapter: new UnifiedLocalAdapter({ runtime: 'llama-cpp', baseUrl: 'http://127.0.0.1:8080', fetchFn }), apiKeyId: null }; } catch { /* offline */ }
    }
    return { apiKeyId: null, fallbackReason: `local runtime ${params.provider} offline` };
  }
  const keys = params.keysRepo.listKeys().filter((k) => k.provider === params.provider && k.status === 'ACTIVE');
  if (keys.length === 0) return { apiKeyId: null, fallbackReason: `no active ${params.provider} API key` };
  let preferredKeyId = params.activeApiKeyId ?? null;
  if (!preferredKeyId && params.modelId && typeof params.keysRepo.listDiscoveredModels === 'function') {
    const vis = params.keysRepo.listDiscoveredModels({ provider: params.provider })
      .find((m) => m.modelId === params.modelId && m.isVisible !== false && m.apiKeyId && keys.some((k) => k.id === m.apiKeyId));
    if (vis?.apiKeyId) preferredKeyId = vis.apiKeyId;
  }
  const ordered = preferredKeyId ? [...keys.filter((k) => k.id === preferredKeyId), ...keys.filter((k) => k.id !== preferredKeyId)] : keys;
  let keyRec = ordered[0], isDemo = true;
  for (const k of ordered) if (!(await params.enclave.withEphemeralSecret(k.encryptedKey, (b) => b.toString('utf8').startsWith('matrix-demo-')))) { keyRec = k; isDemo = false; break; }
  if (isDemo) return { apiKeyId: keyRec.id, fallbackReason: `demo vault key ${keyRec.keyHint}` };
  const resolveSecret = async (id: string) => { const r = params.keysRepo.getKeyById(id); if (!r) throw new Error(`Missing vault key "${id}"`); return params.enclave.withEphemeralSecret(r.encryptedKey, (b) => b.toString('utf8')); };
  if (isOpenAICompatProvider(params.provider)) return { adapter: new OpenAICompatAdapter({ provider: params.provider, resolveSecret, fetchFn }), apiKeyId: keyRec.id, isFreeTier: Boolean(keyRec.isFreeTier) };
  const Ctor = params.provider === 'gemini' ? GeminiAdapter : params.provider === 'anthropic' ? AnthropicAdapter : params.provider === 'openai' ? OpenAIAdapter : OpenRouterAdapter;
  return { adapter: new Ctor({ resolveSecret, fetchFn }), apiKeyId: keyRec.id, isFreeTier: Boolean(keyRec.isFreeTier) };
}
