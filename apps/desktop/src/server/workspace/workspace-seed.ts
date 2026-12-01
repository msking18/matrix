/**
 * @fileoverview Representative starter workspace seeder for `matrix.db` when an
 * uninitialized workspace directory is bootstrapped (`apps/desktop`).
 */

import type {
  ApiKeyRecord,
  ConversationEdgeRecord,
  ConversationNodeRecord,
  ProvenanceSpanRecord,
  UsageLedgerRecord,
} from '../../../../../packages/shared-types/src/index.ts';
import type {
  ApiKeysRepository,
  DagRepository,
  MatrixDatabase,
  ProvenanceRepository,
  UsageLedgerRepository,
} from '../../../../../packages/storage/src/index.ts';
import { DlpSecretFirewall, extractKeyHint, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';

const DEFAULT_PROJECT_ID = 'proj-matrix-default';

/**
 * Resolves the workspace's `projectId` across existing tables (`conversation_nodes` -> `usage_ledger`
 * -> `provenance_spans` -> `node_turns`), falling back to `'proj-matrix-default'` for clean DBs.
 */
export function resolveWorkspaceProjectId(db: MatrixDatabase): string {
  for (const table of ['conversation_nodes', 'usage_ledger', 'provenance_spans', 'node_turns']) {
    const row = db.raw.prepare(`SELECT project_id FROM ${table} ORDER BY rowid ASC LIMIT 1`).get() as { project_id?: string } | undefined;
    if (row?.project_id) return String(row.project_id);
  }
  return DEFAULT_PROJECT_ID;
}

/** Seeds starter demo keys, conversation DAG, usage ledger, and provenance spans if `conversation_nodes` is empty. */
export function seedWorkspaceIfEmpty(
  db: MatrixDatabase,
  enclave: VaultEnclave,
  dlp: DlpSecretFirewall,
  keysRepo: ApiKeysRepository,
  dagRepo: DagRepository,
  usageRepo: UsageLedgerRepository,
  provRepo: ProvenanceRepository,
): { projectId: string } {
  const existing = db.raw.prepare('SELECT project_id FROM conversation_nodes ORDER BY created_at ASC LIMIT 1').get() as { project_id?: string } | undefined;
  if (existing?.project_id) return { projectId: String(existing.project_id) };

  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const month = now.slice(0, 7);
  const projectId = resolveWorkspaceProjectId(db);
  const mkKey = (id: string, provider: ApiKeyRecord['provider'], label: string, raw: string, daily: number, monthly: number, extra?: Partial<ApiKeyRecord>): ApiKeyRecord => {
    dlp.registerSecret(id, raw);
    return { id, provider, label, encryptedKey: enclave.encryptSecret(raw), keyHint: extractKeyHint(raw), dailyBudgetUsd: daily, monthlyBudgetUsd: monthly, alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: now, ...extra };
  };
  const keys: ApiKeyRecord[] = [
    mkKey('key-gemini-1', 'gemini', 'Gemini Primary', 'matrix-demo-gemini-seed-9f2a', 25, 200),
    mkKey('key-anthropic-1', 'anthropic', 'Claude Tier-4', 'matrix-demo-anthropic-seed-4c1e', 40, 350),
    mkKey('key-openrouter-1', 'openrouter', 'OpenRouter Fallback', 'matrix-demo-openrouter-seed-7b09', 15, 120, { remoteCreditLimitUsd: 100, remoteCreditRemainingUsd: 84.5, remoteUsageUsd: 15.5 }),
  ];
  const nodes: ConversationNodeRecord[] = [
    { id: 'node-plan-1', projectId, nodeType: 'ROOT', title: 'Architecture & ADR Spec', role: 'planner', activeProvider: 'anthropic', activeModelId: 'claude-sonnet-4-5', activeApiKeyId: 'key-anthropic-1', memoryNodeIds: ['adr-d10-vault'], status: 'COMPLETED', createdAt: now },
    { id: 'node-route-2', projectId, parentNodeId: 'node-plan-1', nodeType: 'AGENT_BRANCH', title: 'Gateway Router Core', role: 'coder', activeProvider: 'gemini', activeModelId: 'gemini-2.5-pro', activeApiKeyId: 'key-gemini-1', memoryNodeIds: ['adr-d10-vault'], status: 'COMPLETED', createdAt: now },
    { id: 'node-vault-3', projectId, parentNodeId: 'node-route-2', nodeType: 'AGENT_BRANCH', title: 'Enclave Hot-Swap', role: 'coder', activeProvider: 'openrouter', activeModelId: 'anthropic/claude-sonnet-4', activeApiKeyId: 'key-openrouter-1', cognitiveHandoffMd: '<MATRIX_COGNITIVE_HANDOFF>\n- Immediate Next Micro-Task: Seal ephemeral buffers\n</MATRIX_COGNITIVE_HANDOFF>', memoryNodeIds: [], status: 'RUNNING', createdAt: now },
    { id: 'node-arena-4', projectId, parentNodeId: 'node-route-2', nodeType: 'ARENA_FORK', title: 'Arena #1: Local Qwen Coder', role: 'coder', activeProvider: 'ollama', activeModelId: 'qwen2.5-coder:14b', isolatedWorkspacePath: '.matrix/worktrees/arena-qwen', memoryNodeIds: [], status: 'IDLE', createdAt: now },
    { id: 'node-dead-5', projectId, parentNodeId: 'node-plan-1', nodeType: 'DEAD_END', title: 'Sync Keyring Dead-End', role: 'reviewer', activeProvider: 'openai', activeModelId: 'gpt-4.1', memoryNodeIds: [], status: 'DEAD_END', createdAt: now },
  ];
  const edges: ConversationEdgeRecord[] = [
    { id: 'edge-1', projectId, sourceNodeId: 'node-plan-1', targetNodeId: 'node-route-2', edgeType: 'SEQUENTIAL', createdAt: now },
    { id: 'edge-2', projectId, sourceNodeId: 'node-route-2', targetNodeId: 'node-vault-3', edgeType: 'HOT_SWAP_HANDOFF', metadata: { reason: '80% daily quota alert' }, createdAt: now },
    { id: 'edge-3', projectId, sourceNodeId: 'node-route-2', targetNodeId: 'node-arena-4', edgeType: 'ARENA_FORK', createdAt: now },
    { id: 'edge-4', projectId, sourceNodeId: 'node-plan-1', targetNodeId: 'node-dead-5', edgeType: 'SEQUENTIAL', createdAt: now },
  ];
  const usage: UsageLedgerRecord[] = [
    { id: 'use-1', timestamp: now, dateDay: day, dateMonth: month, projectId, conversationNodeId: 'node-plan-1', apiKeyId: 'key-anthropic-1', provider: 'anthropic', requestedModelId: 'claude-sonnet-4-5', modelId: 'claude-sonnet-4-5', wasModelSwapped: false, role: 'planner', inputTokens: 4200, outputTokens: 1850, cachedReadTokens: 1200, cachedWriteTokens: 0, reasoningTokens: 400, totalTokens: 7650, costUsd: 0.048, latencyMs: 1420, wasDeadEnd: false },
    { id: 'use-2', timestamp: now, dateDay: day, dateMonth: month, projectId, conversationNodeId: 'node-route-2', apiKeyId: 'key-gemini-1', provider: 'gemini', requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', wasModelSwapped: false, role: 'coder', inputTokens: 6800, outputTokens: 3100, cachedReadTokens: 2400, cachedWriteTokens: 0, reasoningTokens: 900, totalTokens: 13200, costUsd: 0.036, latencyMs: 1180, wasDeadEnd: false },
    { id: 'use-3', timestamp: now, dateDay: day, dateMonth: month, projectId, conversationNodeId: 'node-vault-3', apiKeyId: 'key-openrouter-1', provider: 'openrouter', requestedModelId: 'claude-sonnet-4', modelId: 'anthropic/claude-sonnet-4', upstreamProvider: 'AWS Bedrock', wasModelSwapped: true, role: 'coder', inputTokens: 3500, outputTokens: 1900, cachedReadTokens: 600, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 6000, costUsd: 0.041, latencyMs: 1650, wasDeadEnd: false },
    { id: 'use-4', timestamp: now, dateDay: day, dateMonth: month, projectId, conversationNodeId: 'node-dead-5', apiKeyId: null, provider: 'openai', requestedModelId: 'gpt-4.1', modelId: 'gpt-4.1', wasModelSwapped: false, role: 'reviewer', inputTokens: 2200, outputTokens: 800, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 3000, costUsd: 0.022, latencyMs: 980, wasDeadEnd: true },
  ];
  const spans: ProvenanceSpanRecord[] = [
    { id: 'span-1', projectId, conversationNodeId: 'node-route-2', turnId: 'turn-2', filePath: 'src/gateway/router.ts', startLine: 1, endLine: 24, astSymbolPath: 'Router.dispatchTurn', lineContentHashes: [], authorType: 'LLM', provider: 'gemini', requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', apiKeyId: 'key-gemini-1', memoryNodeIds: ['adr-d10-vault'], costUsd: 0.024, status: 'DIRTY', createdAt: now },
    { id: 'span-2', projectId, conversationNodeId: 'node-vault-3', turnId: 'turn-3', filePath: 'src/gateway/router.ts', startLine: 25, endLine: 42, astSymbolPath: 'Router.applyFailover', lineContentHashes: [], authorType: 'LLM', provider: 'openrouter', requestedModelId: 'claude-sonnet-4', modelId: 'anthropic/claude-sonnet-4', upstreamProvider: 'AWS Bedrock', apiKeyId: 'key-openrouter-1', memoryNodeIds: [], costUsd: 0.031, status: 'DIRTY', createdAt: now },
    { id: 'span-3', projectId, conversationNodeId: 'node-plan-1', turnId: 'turn-1', filePath: 'src/vault/enclave.ts', startLine: 1, endLine: 32, astSymbolPath: 'VaultEnclave.sealSecret', lineContentHashes: [], authorType: 'LLM', provider: 'anthropic', requestedModelId: 'claude-sonnet-4-5', modelId: 'claude-sonnet-4-5', apiKeyId: 'key-anthropic-1', memoryNodeIds: ['adr-d10-vault'], costUsd: 0.048, status: 'COMMITTED', vcsRevisionId: 'rev-demo-01', createdAt: now },
    { id: 'span-4', projectId, conversationNodeId: 'node-arena-4', turnId: 'turn-4', filePath: 'src/auth/jwt.ts', startLine: 1, endLine: 18, astSymbolPath: 'verifyJwtClaims', lineContentHashes: [], authorType: 'LLM', provider: 'ollama', requestedModelId: 'qwen2.5-coder:14b', modelId: 'qwen2.5-coder:14b', apiKeyId: null, memoryNodeIds: [], costUsd: 0, status: 'DIRTY', createdAt: now },
  ];
  db.transaction(() => {
    for (const k of keys) keysRepo.upsertKey(k);
    for (const n of nodes) dagRepo.createNode(n);
    for (const e of edges) dagRepo.createEdge(e);
    for (const u of usage) usageRepo.recordUsage(u);
    for (const s of spans) provRepo.insertSpan(s);
  });
  return { projectId };
}
