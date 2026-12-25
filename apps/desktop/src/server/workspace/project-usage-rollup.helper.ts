/**
 * @fileoverview Read-only cross-project `usage_ledger` collector for workspace-wide
 * FinOps project breakdown aggregation (`apps/desktop`).
 */

import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentRole,
  AuthorType,
  ProvenanceSpanRecord,
  ProvenanceStatus,
  ProviderId,
  UsageLedgerRecord,
} from '../../../../../packages/shared-types/src/index.ts';

/** Grouped usage ledger and provenance rows for a single registered or active Matrix workspace. */
export interface ProjectUsageGroup {
  projectId: string;
  projectName: string;
  workspaceDir: string;
  usageRows: UsageLedgerRecord[];
  provenanceSpans?: ProvenanceSpanRecord[];
}

type SqlRow = Record<string, unknown>;
interface UsageCacheEntry {
  stamp: string;
  usageRows: UsageLedgerRecord[];
  provenanceSpans: ProvenanceSpanRecord[];
}
const usageCache = new Map<string, UsageCacheEntry>();

function dbStamp(dbPath: string): string | null {
  try {
    const s1 = statSync(dbPath);
    let walTag = '0:0';
    try { const s2 = statSync(`${dbPath}-wal`); walTag = `${s2.mtimeMs}:${s2.size}`; } catch { /* no wal */ }
    return `${s1.mtimeMs}:${s1.size}:${walTag}`;
  } catch { return null; }
}

function normalizePath(dir: string): string {
  const abs = resolve(dir);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function mapUsageRow(row: SqlRow): UsageLedgerRecord {
  return {
    id: String(row.id),
    timestamp: String(row.timestamp),
    dateDay: String(row.date_day),
    dateMonth: String(row.date_month),
    projectId: String(row.project_id),
    conversationNodeId: String(row.conversation_node_id),
    apiKeyId: row.api_key_id !== null && row.api_key_id !== undefined ? String(row.api_key_id) : null,
    provider: row.provider as ProviderId,
    requestedModelId: String(row.requested_model_id),
    modelId: String(row.model_id),
    upstreamProvider: (row.upstream_provider as string | null) ?? null,
    providerGenerationId: (row.provider_generation_id as string | null) ?? null,
    wasModelSwapped: Boolean(row.was_model_swapped),
    role: row.role as AgentRole,
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    cachedReadTokens: Number(row.cached_read_tokens ?? 0),
    cachedWriteTokens: Number(row.cached_write_tokens ?? 0),
    reasoningTokens: Number(row.reasoning_tokens ?? 0),
    totalTokens: Number(row.total_tokens ?? 0),
    inputCostUsd: Number(row.input_cost_usd ?? 0),
    outputCostUsd: Number(row.output_cost_usd ?? 0),
    cacheDiscountUsd: Number(row.cache_discount_usd ?? 0),
    costUsd: Number(row.cost_usd ?? 0),
    latencyMs: Number(row.latency_ms ?? 0),
    wasDeadEnd: Boolean(row.was_dead_end),
  };
}

function mapSpanRow(row: SqlRow): ProvenanceSpanRecord {
  const hashesRaw = (row.line_content_hashes as string | null) ?? '[]';
  const memoryRaw = (row.memory_node_ids as string | null) ?? '[]';
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    conversationNodeId: String(row.conversation_node_id),
    turnId: String(row.turn_id),
    filePath: String(row.file_path),
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
    astSymbolPath: (row.ast_symbol_path as string | null) ?? null,
    lineContentHashes: JSON.parse(hashesRaw) as string[],
    authorType: row.author_type as AuthorType,
    provider: (row.provider as ProviderId | null) ?? null,
    requestedModelId: (row.requested_model_id as string | null) ?? null,
    modelId: (row.model_id as string | null) ?? null,
    upstreamProvider: (row.upstream_provider as string | null) ?? null,
    apiKeyId: (row.api_key_id as string | null) ?? null,
    memoryNodeIds: JSON.parse(memoryRaw) as string[],
    costUsd: Number(row.cost_usd ?? 0),
    status: row.status as ProvenanceStatus,
    vcsRevisionId: (row.vcs_revision_id as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}

function readWorkspaceTelemetry(workspaceDir: string, normKey: string): {
  usageRows: UsageLedgerRecord[];
  provenanceSpans: ProvenanceSpanRecord[];
} {
  const dbPath = join(workspaceDir, '.matrix', 'matrix.db');
  const stamp = dbStamp(dbPath);
  if (!stamp) { usageCache.delete(normKey); return { usageRows: [], provenanceSpans: [] }; }
  const cached = usageCache.get(normKey);
  if (cached && cached.stamp === stamp) {
    return { usageRows: cached.usageRows, provenanceSpans: cached.provenanceSpans };
  }
  if (!existsSync(dbPath)) return { usageRows: [], provenanceSpans: [] };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('usage_ledger', 'provenance_spans')").all() as SqlRow[])
        .map((r) => String(r.name)),
    );
    const usageRows = tables.has('usage_ledger')
      ? (db.prepare('SELECT * FROM usage_ledger ORDER BY timestamp ASC, id ASC').all() as SqlRow[]).map(mapUsageRow)
      : [];
    const provenanceSpans = tables.has('provenance_spans')
      ? (db.prepare('SELECT * FROM provenance_spans ORDER BY file_path ASC, start_line ASC, id ASC').all() as SqlRow[]).map(mapSpanRow)
      : [];
    usageCache.set(normKey, { stamp, usageRows, provenanceSpans });
    return { usageRows, provenanceSpans };
  } catch {
    return { usageRows: [], provenanceSpans: [] };
  } finally {
    try { db?.close(); } catch { /* ignore close error */ }
  }
}

/**
 * Collects `usage_ledger` and `provenance_spans` rows for the active workspace and all other registered workspaces.
 */
export function collectRegisteredProjectUsage(
  activeWs: { projectId: string; workspaceDir: string; usageRows: UsageLedgerRecord[]; provenanceSpans?: ProvenanceSpanRecord[] } | null,
  registeredWorkspaces: Array<{ workspaceDir: string; workspaceName: string }>,
  openWsList: Array<{ projectId: string; workspaceDir: string; usageRows: UsageLedgerRecord[]; provenanceSpans?: ProvenanceSpanRecord[] }> = [],
): ProjectUsageGroup[] {
  const groups: ProjectUsageGroup[] = [];
  const seen = new Set<string>();
  const openMap = new Map(openWsList.map((w) => [normalizePath(w.workspaceDir), w]));

  if (activeWs) {
    const normActive = normalizePath(activeWs.workspaceDir);
    seen.add(normActive);
    const match = registeredWorkspaces.find((w) => normalizePath(w.workspaceDir) === normActive);
    groups.push({
      projectId: activeWs.projectId,
      projectName: match?.workspaceName || basename(activeWs.workspaceDir) || activeWs.projectId,
      workspaceDir: activeWs.workspaceDir,
      usageRows: activeWs.usageRows,
      provenanceSpans: activeWs.provenanceSpans ?? [],
    });
  }

  for (const ws of registeredWorkspaces) {
    const norm = normalizePath(ws.workspaceDir);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const openHit = openMap.get(norm);
    let usageRows: UsageLedgerRecord[];
    let provenanceSpans: ProvenanceSpanRecord[];
    if (openHit) {
      usageRows = openHit.usageRows;
      provenanceSpans = openHit.provenanceSpans ?? readWorkspaceTelemetry(ws.workspaceDir, norm).provenanceSpans;
    } else {
      const read = readWorkspaceTelemetry(ws.workspaceDir, norm);
      usageRows = read.usageRows;
      provenanceSpans = read.provenanceSpans;
    }
    if (usageRows.length === 0 && provenanceSpans.length === 0) continue;
    const fallbackProjectId = usageRows[0]?.projectId ?? provenanceSpans[0]!.projectId;
    groups.push({
      projectId: openHit?.projectId ?? fallbackProjectId,
      projectName: ws.workspaceName || basename(ws.workspaceDir) || fallbackProjectId,
      workspaceDir: ws.workspaceDir,
      usageRows,
      provenanceSpans,
    });
  }

  return groups;
}
