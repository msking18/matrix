/**
 * @fileoverview Per-(poolKey, serverId) MCP health diagnostics, bounded 200-entry
 * DLP-scrubbed stderr/protocol/lifecycle ring buffer, and `mcp.status` event emission.
 */
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';

export type McpHealthStatus = 'connected' | 'auth_required' | 'error' | 'stopped';
export type McpLogLevel = 'info' | 'warn' | 'error';
export type McpLogStream = 'stderr' | 'protocol' | 'lifecycle';

export interface McpLogEntry {
  timestamp: string;
  level: McpLogLevel;
  stream: McpLogStream;
  message: string;
}

export interface McpServerDiagnosticRecord {
  poolKey: string;
  serverId: string;
  status: McpHealthStatus;
  lastError?: string;
  lastCheckedAt: string;
  pid?: number;
  sessionId?: string;
  logCount: number;
}

export interface McpDiagnosticsOptions {
  eventBus?: DaemonEventBus;
  dlpFirewall?: DlpSecretFirewall;
  maxLogs?: number;
}

export interface McpStatusUpdate {
  status: McpHealthStatus;
  lastError?: string | null;
  pid?: number | null;
  sessionId?: string | null;
}

interface InternalEntry {
  poolKey: string;
  serverId: string;
  status: McpHealthStatus;
  lastError?: string;
  lastCheckedAt: string;
  pid?: number;
  sessionId?: string;
  logs: McpLogEntry[];
}

export const DEFAULT_MCP_DIAG_LOG_LIMIT = 200;

const diagKey = (poolKey: string, serverId: string): string => `${poolKey}::${serverId}`;

const toRecord = (e: InternalEntry): McpServerDiagnosticRecord => ({
  poolKey: e.poolKey,
  serverId: e.serverId,
  status: e.status,
  ...(e.lastError ? { lastError: e.lastError } : {}),
  lastCheckedAt: e.lastCheckedAt,
  ...(e.pid !== undefined ? { pid: e.pid } : {}),
  ...(e.sessionId !== undefined ? { sessionId: e.sessionId } : {}),
  logCount: e.logs.length,
});

/** Tracks MCP server health states and DLP-scrubbed diagnostic logs across daemon/workspace pools. */
export class McpDiagnosticsService {
  private readonly eventBus?: DaemonEventBus;
  private readonly dlpFirewall?: DlpSecretFirewall;
  private readonly maxLogs: number;
  private readonly entries = new Map<string, InternalEntry>();

  constructor(options: McpDiagnosticsOptions = {}) {
    this.eventBus = options.eventBus;
    this.dlpFirewall = options.dlpFirewall;
    this.maxLogs = Number.isFinite(options.maxLogs) && (options.maxLogs ?? 0) > 0
      ? Math.floor(options.maxLogs!)
      : DEFAULT_MCP_DIAG_LOG_LIMIT;
  }

  private scrub(text: string): string {
    return this.dlpFirewall ? this.dlpFirewall.scrub(text).sanitizedText : text;
  }

  private ensure(poolKey: string, serverId: string): InternalEntry {
    const key = diagKey(poolKey, serverId);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { poolKey, serverId, status: 'stopped', lastCheckedAt: '', logs: [] };
      this.entries.set(key, entry);
    }
    return entry;
  }

  /** Updates server health state and publishes `mcp.status` on `DaemonEventBus` when state transitions. */
  recordStatus(poolKey: string, serverId: string, update: McpStatusUpdate): McpServerDiagnosticRecord {
    const existing = this.entries.get(diagKey(poolKey, serverId));
    const prevStatus = existing?.status;
    const prevError = existing?.lastError;
    const entry = existing ?? this.ensure(poolKey, serverId);
    entry.status = update.status;
    entry.lastCheckedAt = new Date().toISOString();
    if (update.lastError === null) entry.lastError = undefined;
    else if (typeof update.lastError === 'string') entry.lastError = this.scrub(update.lastError);
    else if (update.status === 'connected') entry.lastError = undefined;
    if (update.pid === null) entry.pid = undefined;
    else if (typeof update.pid === 'number') entry.pid = update.pid;
    if (update.sessionId === null) entry.sessionId = undefined;
    else if (typeof update.sessionId === 'string') entry.sessionId = update.sessionId;

    const record = toRecord(entry);
    const changed = !existing || prevStatus !== entry.status || (entry.status === 'error' && prevError !== entry.lastError);
    if (changed) {
      this.eventBus?.publish({
        topic: 'mcp.status',
        source: 'McpDiagnostics',
        ...(poolKey !== 'global' ? { workspaceId: poolKey } : {}),
        payload: { ...record },
      });
    }
    return record;
  }

  /** Appends a DLP-scrubbed log entry into the bounded 200-entry ring buffer for `(poolKey, serverId)`. */
  appendLog(
    poolKey: string,
    serverId: string,
    input: { level?: McpLogLevel; stream?: McpLogStream; message: string },
  ): McpLogEntry {
    const entry = this.ensure(poolKey, serverId);
    const log: McpLogEntry = {
      timestamp: new Date().toISOString(),
      level: input.level ?? 'info',
      stream: input.stream ?? 'stderr',
      message: this.scrub(String(input.message ?? '')),
    };
    entry.logs.push(log);
    if (entry.logs.length > this.maxLogs) {
      entry.logs.splice(0, entry.logs.length - this.maxLogs);
    }
    return log;
  }

  /** Returns the current diagnostic snapshot for `(poolKey, serverId)`, if tracked. */
  getEntry(poolKey: string, serverId: string): McpServerDiagnosticRecord | undefined {
    const entry = this.entries.get(diagKey(poolKey, serverId));
    return entry ? toRecord(entry) : undefined;
  }

  /** Lists diagnostic snapshots filtered by `poolKey`, `poolKeys`, and/or `serverId`. */
  getDiagnostics(filter?: { poolKey?: string; poolKeys?: readonly string[]; serverId?: string }): McpServerDiagnosticRecord[] {
    const poolSet = filter?.poolKeys ? new Set(filter.poolKeys) : null;
    const out: McpServerDiagnosticRecord[] = [];
    for (const entry of this.entries.values()) {
      if (filter?.poolKey && entry.poolKey !== filter.poolKey) continue;
      if (poolSet && !poolSet.has(entry.poolKey)) continue;
      if (filter?.serverId && entry.serverId !== filter.serverId) continue;
      out.push(toRecord(entry));
    }
    return out.sort((a, b) => a.serverId.localeCompare(b.serverId) || a.poolKey.localeCompare(b.poolKey));
  }

  /** Returns bounded log entries for `(poolKey, serverId)`. */
  getLogs(poolKey: string, serverId: string, limit?: number): McpLogEntry[] {
    const logs = this.entries.get(diagKey(poolKey, serverId))?.logs ?? [];
    if (limit === undefined) return logs.map((l) => ({ ...l }));
    const n = Math.max(0, Math.floor(limit));
    return n === 0 ? [] : logs.slice(-n).map((l) => ({ ...l }));
  }

  /** Clears buffered logs for `(poolKey, serverId)`. */
  clearLogs(poolKey: string, serverId: string): void {
    const entry = this.entries.get(diagKey(poolKey, serverId));
    if (entry) entry.logs.length = 0;
  }
}
