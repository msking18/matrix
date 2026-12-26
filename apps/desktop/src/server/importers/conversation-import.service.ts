/**
 * @fileoverview External conversation discovery, Zero-Trust DLP scrubbing,
 * idempotent deduplication, and DAG/transcript persistence service.
 */
import { randomUUID } from 'node:crypto';
import type { AgentRole, ImportedGraphMode, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { ApiKeysRepository, DagRepository, MatrixDatabase, PersistedNodeTurn, PersistedTurnEvent, TurnsRepository } from '../../../../../packages/storage/src/index.ts';
import { resolveConfiguredDefaultModel, type ResolvedDefaultModel } from '../registry/default-model.helper.ts';
import type { ProjectGraphService } from '../project/project-graph-service.ts';
import { listAntigravityConversations, parseAntigravityConversation } from './antigravity.adapter.ts';
import { listClaudeCodeConversations, parseClaudeCodeConversation } from './claude-code.adapter.ts';
import { listCodexConversations, parseCodexConversation } from './codex.adapter.ts';
import { normalizeWorkspacePath, type ExternalConversationSummary, type ExternalSourceId, type ImportedGraphBundle, type ImportedNodeDraft } from './importer-types.ts';

const MAX_LIST_RESULTS = 100;
const MAX_HANDOFF_CHARS = 6000;
const VALID_PROVIDERS = new Set<ProviderId>(['gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'lm-studio', 'llama-cpp', 'vllm']);

export interface ListExternalConversationsOptions {
  source?: ExternalSourceId | 'all'; workspaceDir?: string; customDirs?: Partial<Record<ExternalSourceId, string>>;
}
export interface ImportExternalConversationOptions {
  source: ExternalSourceId; externalId?: string; filePath?: string; mode: ImportedGraphMode;
  projectId: string; workspaceDir: string;
  dagRepo: DagRepository; turnsRepo: TurnsRepository; projectGraph: ProjectGraphService;
  db?: MatrixDatabase; dlpFirewall?: DlpSecretFirewall; customDirs?: Partial<Record<ExternalSourceId, string>>;
  keysRepo?: Pick<ApiKeysRepository, 'listKeys' | 'listDiscoveredModels'>;
  defaultModel?: ResolvedDefaultModel;
}
export interface ImportExternalConversationResult {
  rootNodeId: string; nodeIds: string[]; edgeCount: number; turnCount: number;
  readOnly: boolean; source: ExternalSourceId; alreadyImported: boolean;
}

function matchesWorkspaceDir(candidate?: string, workspaceDir?: string): boolean {
  const a = normalizeWorkspacePath(candidate), b = normalizeWorkspacePath(workspaceDir);
  return Boolean(a && b && (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b));
}

function mapExternalProvider(modelId?: string, hint?: string): ProviderId {
  const m = (modelId ?? '').toLowerCase();
  if (m.includes('claude')) return 'anthropic';
  if (/(?:^|[\s/:-])(gpt|o1|o3|o4|codex)/.test(m) || m.includes('codex') || m.includes('openai')) return 'openai';
  if (m.includes('gemini')) return 'gemini';
  return hint && VALID_PROVIDERS.has(hint as ProviderId) ? (hint as ProviderId) : 'gemini';
}

const mapExternalRole = (role?: string): AgentRole => (role === 'planner' || role === 'coder' || role === 'reviewer' ? role : 'coder');

function scrubValue(value: unknown, dlp: DlpSecretFirewall, depth = 0): unknown {
  if (depth > 8 || value == null) return value;
  if (typeof value === 'string') return dlp.scrub(value).sanitizedText;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, dlp, depth + 1));
  if (typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrubValue(v, dlp, depth + 1);
  return out;
}

function buildImportedHandoffMd(
  source: ExternalSourceId, title: string, provider: ProviderId, modelId: string, turns: Array<{ role: string; content: string }>,
): string {
  const open = '<MATRIX_COGNITIVE_HANDOFF>', close = '</MATRIX_COGNITIVE_HANDOFF>';
  const header = `source: ${source}\ntitle: ${title}\nmodel: ${provider}/${modelId}\nimported_turns: ${turns.length}`;
  const recent = turns.filter((t) => (t.role === 'user' || t.role === 'assistant') && t.content.trim().length > 0).slice(-6);
  const cap = recent.length > 0 ? Math.max(200, Math.floor(4800 / recent.length)) : 0;
  const lines = recent.map((t) => {
    const txt = t.content.trim();
    return `[${t.role.toUpperCase()}]: ${txt.length > cap ? `${txt.slice(0, cap - 1).trimEnd()}…` : txt}`;
  });
  let body = lines.length > 0 ? `${header}\n\n${lines.join('\n\n')}` : header;
  const maxBody = MAX_HANDOFF_CHARS - open.length - close.length - 2;
  if (body.length > maxBody) body = `${body.slice(0, Math.max(0, maxBody - 1)).trimEnd()}…`;
  return `${open}\n${body}\n${close}`;
}

async function loadExternalBundle(opts: ImportExternalConversationOptions): Promise<ImportedGraphBundle> {
  const { source, externalId, filePath, customDirs } = opts;
  if (source === 'antigravity') return parseAntigravityConversation({ conversationId: externalId, filePath, brainDir: customDirs?.antigravity });
  if (filePath) return source === 'claude-code' ? parseClaudeCodeConversation(filePath) : parseCodexConversation(filePath);
  if (!externalId) throw new Error(`${source} import requires externalId or filePath.`);
  const list = source === 'claude-code'
    ? listClaudeCodeConversations({ claudeDir: customDirs?.['claude-code'] })
    : listCodexConversations({ codexDir: customDirs?.codex });
  const found = list.find((s) => s.externalId === externalId);
  if (!found) throw new Error(`${source} conversation not found: ${externalId}`);
  return source === 'claude-code' ? parseClaudeCodeConversation(found.filePath) : parseCodexConversation(found.filePath);
}

/** Aggregates external conversations across Antigravity, Claude Code, and Codex, workspace-first. */
export async function listExternalConversations(opts: ListExternalConversationsOptions = {}): Promise<ExternalConversationSummary[]> {
  const sources: ExternalSourceId[] = opts.source && opts.source !== 'all' ? [opts.source] : ['antigravity', 'claude-code', 'codex'];
  const all: ExternalConversationSummary[] = [];
  for (const src of sources) {
    try {
      const items = src === 'antigravity'
        ? await listAntigravityConversations({ brainDir: opts.customDirs?.antigravity, workspacePath: opts.workspaceDir })
        : src === 'claude-code'
          ? listClaudeCodeConversations({ claudeDir: opts.customDirs?.['claude-code'], workspacePath: opts.workspaceDir })
          : listCodexConversations({ codexDir: opts.customDirs?.codex, workspacePath: opts.workspaceDir });
      for (const item of items) all.push({ ...item, ...(opts.workspaceDir ? { matchesWorkspace: matchesWorkspaceDir(item.workspacePath, opts.workspaceDir) } : {}) });
    } catch { /* isolate missing or unreadable source directory */ }
  }
  all.sort((a, b) => (Number(Boolean(b.matchesWorkspace)) - Number(Boolean(a.matchesWorkspace))) || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return all.slice(0, MAX_LIST_RESULTS);
}

/** Parses, DLP-scrubs, deduplicates, and persists an external conversation bundle into SQLite. */
export async function importExternalConversation(opts: ImportExternalConversationOptions): Promise<ImportExternalConversationResult> {
  const bundle = await loadExternalBundle(opts);
  if (!bundle.nodes.length) throw new Error(`No conversation nodes found in ${opts.source} bundle.`);
  const rootDraft = bundle.nodes.find((n) => n.externalId === bundle.rootExternalId) ?? bundle.nodes[0];
  const existing = opts.dagRepo.findNodeByExternalId(opts.projectId, opts.source, rootDraft.externalId);
  if (existing) {
    return { rootNodeId: existing.id, nodeIds: [existing.id], edgeCount: 0, turnCount: 0, readOnly: Boolean(existing.readOnly), source: opts.source, alreadyImported: true };
  }

  const dlp = opts.dlpFirewall ?? new DlpSecretFirewall(), now = new Date().toISOString();
  const readOnly = opts.mode === 'read-only', idPrefix = `imp-${opts.source.slice(0, 2)}`;
  const idByExt = new Map<string, string>(), draftsToCreate: Array<{ draft: ImportedNodeDraft; nodeId: string }> = [];
  for (const draft of bundle.nodes) {
    const dup = opts.dagRepo.findNodeByExternalId(opts.projectId, opts.source, draft.externalId);
    if (dup) { idByExt.set(draft.externalId, dup.id); continue; }
    const nodeId = `${idPrefix}-${randomUUID().slice(0, 10)}`;
    idByExt.set(draft.externalId, nodeId);
    draftsToCreate.push({ draft, nodeId });
  }

  const createdNodeIds: string[] = [], allTurns: PersistedNodeTurn[] = [];
  for (const { draft, nodeId } of draftsToCreate) {
    const modelId = draft.modelId?.trim() || draft.turns.find((t) => t.modelId?.trim())?.modelId?.trim() || 'external-imported';
    const provider = mapExternalProvider(modelId, draft.provider);
    const title = dlp.scrub(draft.title || draft.externalId).sanitizedText;
    const nodeTurns: PersistedNodeTurn[] = draft.turns.map((turn, idx) => {
      const turnId = randomUUID(), tModel = turn.modelId?.trim() || modelId, ts = turn.createdAt || draft.createdAt || now;
      const inTok = turn.inputTokens ?? 0, outTok = turn.outputTokens ?? 0;
      const events: PersistedTurnEvent[] = (turn.events ?? []).map((ev, seq) => ({
        id: randomUUID(), turnId, seq, eventType: ev.eventType, createdAt: ev.createdAt || ts,
        ...(ev.toolName ? { toolName: dlp.scrub(ev.toolName).sanitizedText } : {}),
        payload: scrubValue(ev.payload ?? {}, dlp) as Record<string, unknown>,
      }));
      return {
        id: turnId, projectId: opts.projectId, conversationNodeId: nodeId, turnIndex: idx,
        role: turn.role, status: 'COMPLETED', provider: mapExternalProvider(tModel, turn.provider ?? provider), modelId: tModel,
        content: dlp.scrub(turn.content ?? '').sanitizedText,
        ...(turn.reasoningText !== undefined ? { reasoningText: dlp.scrub(turn.reasoningText).sanitizedText } : {}),
        attachments: [], skills: [], mcpTools: [], inputTokens: inTok, outputTokens: outTok,
        costUsd: 0, totalTokens: inTok + outTok, createdAt: ts, completedAt: ts, events,
      };
    });
    const nodeModel = readOnly
      ? { provider, modelId, apiKeyId: null as string | null }
      : resolveConfiguredDefaultModel({
        preferred: { provider, modelId },
        keysRepo: opts.keysRepo,
        settings: opts.defaultModel ? { orchestration: { orchestrator: opts.defaultModel } } : undefined,
      });
    opts.dagRepo.createNode({
      id: nodeId, projectId: opts.projectId,
      parentNodeId: draft.parentExternalId ? (idByExt.get(draft.parentExternalId) ?? null) : null,
      nodeType: 'AGENT_BRANCH', title, role: mapExternalRole(draft.role),
      activeProvider: nodeModel.provider, activeModelId: nodeModel.modelId, activeApiKeyId: nodeModel.apiKeyId ?? null,
      cognitiveHandoffMd: buildImportedHandoffMd(opts.source, title, provider, modelId, nodeTurns),
      memoryNodeIds: [], status: readOnly ? 'COMPLETED' : 'IDLE', createdAt: draft.createdAt || now, source: opts.source, externalId: draft.externalId, readOnly,
    });
    createdNodeIds.push(nodeId);
    allTurns.push(...nodeTurns);
  }

  let edgeCount = 0;
  const seenEdges = new Set<string>();
  for (const edge of bundle.edges) {
    const srcId = idByExt.get(edge.fromExternalId), dstId = idByExt.get(edge.toExternalId);
    if (!srcId || !dstId || srcId === dstId || seenEdges.has(`${srcId}->${dstId}`)) continue;
    seenEdges.add(`${srcId}->${dstId}`);
    opts.dagRepo.createEdge({
      id: `imp-edge-${randomUUID().slice(0, 10)}`, projectId: opts.projectId, sourceNodeId: srcId, targetNodeId: dstId,
      edgeType: edge.edgeType, metadata: { importedSource: opts.source }, createdAt: now,
    });
    edgeCount++;
  }

  if (allTurns.length > 0) opts.turnsRepo.insertBatch(allTurns);
  if (bundle.nodes.length > 1 && createdNodeIds.length > 0) {
    const groupName = `Imported: ${dlp.scrub(bundle.title || rootDraft.externalId).sanitizedText}`;
    const pg = opts.projectGraph as ProjectGraphService & { createGroup?: (input: { name: string; color?: 'cyan' }) => { id: string } };
    const group = typeof pg.createGroup === 'function' ? pg.createGroup({ name: groupName, color: 'cyan' }) : opts.projectGraph.upsertGroup({ name: groupName, color: 'cyan' });
    for (const nodeId of createdNodeIds) opts.projectGraph.updateConversationNode(opts.db as MatrixDatabase, { nodeId, groupId: group.id });
  }

  return {
    rootNodeId: idByExt.get(rootDraft.externalId)!, nodeIds: createdNodeIds, edgeCount,
    turnCount: allTurns.length, readOnly, source: opts.source, alreadyImported: false,
  };
}
