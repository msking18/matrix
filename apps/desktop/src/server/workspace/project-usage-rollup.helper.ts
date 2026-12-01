/**
 * @fileoverview Read-only cross-project `usage_ledger` collector for workspace-wide
 * FinOps project breakdown aggregation (`apps/desktop`).
 */

import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentRole, ProviderId, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';

/** Grouped usage ledger rows for a single registered or active Matrix workspace. */
export interface ProjectUsageGroup {
  projectId: string;
  projectName: string;
  workspaceDir: string;
  usageRows: UsageLedgerRecord[];
}

type SqlRow = Record<string, unknown>;
interface UsageCacheEntry { stamp: string; usageRows: UsageLedgerRecord[]; }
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
    costUsd: Number(row.cost_usd ?? 0),
    latencyMs: Number(row.latency_ms ?? 0),
    wasDeadEnd: Boolean(row.was_dead_end),
  };
}

function readWorkspaceUsageRows(workspaceDir: string, normKey: string): UsageLedgerRecord[] {
  const dbPath = join(workspaceDir, '.matrix', 'matrix.db');
  const stamp = dbStamp(dbPath);
  if (!stamp) { usageCache.delete(normKey); return []; }
  const cached = usageCache.get(normKey);
  if (cached && cached.stamp === stamp) return cached.usageRows;
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_ledger'").get();
    if (!hasTable) { usageCache.set(normKey, { stamp, usageRows: [] }); return []; }
    const rows = (db.prepare('SELECT * FROM usage_ledger ORDER BY timestamp ASC, id ASC').all() as SqlRow[]).map(mapUsageRow);
    usageCache.set(normKey, { stamp, usageRows: rows });
    return rows;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore close error */ }
  }
}

/**
 * Collects `usage_ledger` rows for the active workspace and all other registered workspaces.
 */
export function collectRegisteredProjectUsage(
  activeWs: { projectId: string; workspaceDir: string; usageRows: UsageLedgerRecord[] } | null,
  registeredWorkspaces: Array<{ workspaceDir: string; workspaceName: string }>,
  openWsList: Array<{ projectId: string; workspaceDir: string; usageRows: UsageLedgerRecord[] }> = [],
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
    });
  }

  for (const ws of registeredWorkspaces) {
    const norm = normalizePath(ws.workspaceDir);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const openHit = openMap.get(norm);
    const usageRows = openHit ? openHit.usageRows : readWorkspaceUsageRows(ws.workspaceDir, norm);
    if (usageRows.length === 0) continue;
    groups.push({
      projectId: openHit?.projectId ?? usageRows[0]!.projectId,
      projectName: ws.workspaceName || basename(ws.workspaceDir) || usageRows[0]!.projectId,
      workspaceDir: ws.workspaceDir,
      usageRows,
    });
  }

  return groups;
}
