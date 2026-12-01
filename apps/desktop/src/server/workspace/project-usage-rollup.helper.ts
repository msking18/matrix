/**
 * @fileoverview Read-only cross-project `usage_ledger` collector for workspace-wide
 * FinOps project breakdown aggregation (`apps/desktop`).
 */

import { existsSync } from 'node:fs';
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

function readWorkspaceUsageRows(workspaceDir: string): UsageLedgerRecord[] {
  const dbPath = join(workspaceDir, '.matrix', 'matrix.db');
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_ledger'").get();
    if (!hasTable) return [];
    const rows = db.prepare('SELECT * FROM usage_ledger ORDER BY timestamp ASC, id ASC').all() as SqlRow[];
    return rows.map(mapUsageRow);
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch { /* ignore close error */ }
  }
}

/**
 * Collects `usage_ledger` rows for the active workspace and all other registered workspaces.
 */
export function collectRegisteredProjectUsage(
  activeWs: { projectId: string; workspaceDir: string; usageRows: UsageLedgerRecord[] } | null,
  registeredWorkspaces: Array<{ workspaceDir: string; workspaceName: string }>,
): ProjectUsageGroup[] {
  const groups: ProjectUsageGroup[] = [];
  const seen = new Set<string>();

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
    const usageRows = readWorkspaceUsageRows(ws.workspaceDir);
    if (usageRows.length === 0) continue;
    groups.push({
      projectId: usageRows[0]!.projectId,
      projectName: ws.workspaceName || basename(ws.workspaceDir) || usageRows[0]!.projectId,
      workspaceDir: ws.workspaceDir,
      usageRows,
    });
  }

  return groups;
}
