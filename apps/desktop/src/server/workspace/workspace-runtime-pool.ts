/**
 * @fileoverview Multi-project concurrent workspace runtime pool with client refcounting,
 * focus tracking, activity touch, and safe idle eviction (ADR D1 / Phase 1).
 */
import { resolve } from 'node:path';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { WorkspaceRuntime, type WorkspaceRuntimeOptions } from './workspace-runtime.ts';

const DEFAULT_IDLE_TTL_MS = 15 * 60_000;

/** Live status snapshot for an open workspace inside {@link WorkspaceRuntimePool}. */
export interface PooledWorkspaceSummary {
  workspaceId: string; workspaceDir: string; workspaceName: string;
  attachedClients: number; activeTurns: number; activeSubagents: number; activeBgTasks: number; activeSwarms?: number;
  lastActivityAt: string;
}

/** Configuration options for constructing a {@link WorkspaceRuntimePool}. */
export interface WorkspaceRuntimePoolOptions {
  globalRegistry: GlobalRegistryService;
  eventBus: DaemonEventBus;
  idleTtlMs?: number;
  runtimeOptions?: WorkspaceRuntimeOptions;
  getActiveTurnCount?: (workspaceId: string) => number;
}

interface PoolEntry {
  workspaceId: string; workspaceDir: string; workspaceName: string;
  runtime: WorkspaceRuntime; clients: Set<string>; lastActivityMs: number;
}

/** Manages concurrent open {@link WorkspaceRuntime} instances keyed by `workspaceId`. */
export class WorkspaceRuntimePool {
  private readonly globalRegistry: GlobalRegistryService;
  private readonly eventBus: DaemonEventBus;
  private readonly idleTtlMs: number;
  private readonly runtimeOptions: WorkspaceRuntimeOptions;
  private readonly getActiveTurnCount?: (workspaceId: string) => number;
  private readonly entries = new Map<string, PoolEntry>();
  private readonly clientWorkspace = new Map<string, string>();
  private readonly focusOrder: string[] = [];
  private evictTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: WorkspaceRuntimePoolOptions) {
    this.globalRegistry = opts.globalRegistry;
    this.eventBus = opts.eventBus;
    this.idleTtlMs = typeof opts.idleTtlMs === 'number' && Number.isFinite(opts.idleTtlMs) && opts.idleTtlMs >= 0
      ? opts.idleTtlMs : DEFAULT_IDLE_TTL_MS;
    this.runtimeOptions = opts.runtimeOptions ?? {};
    this.getActiveTurnCount = opts.getActiveTurnCount;
    const intervalMs = Math.max(10, Math.min(60_000, this.idleTtlMs || 60_000));
    this.evictTimer = setInterval(() => { this.evictIdle(); }, intervalMs);
    this.evictTimer.unref?.();
  }

  /** Opens or reuses a {@link WorkspaceRuntime} by directory path or stable `workspaceId`. */
  open(dirOrWorkspaceId: string, forcedDbPath?: string): { workspaceId: string; runtime: WorkspaceRuntime } {
    const raw = typeof dirOrWorkspaceId === 'string' ? dirOrWorkspaceId.trim() : '';
    if (!raw) throw new Error('Workspace directory or ID must be non-empty');
    const byId = this.globalRegistry.getWorkspaceById(raw);
    const item = byId
      ? this.globalRegistry.syncWorkspaceOpened(byId.workspaceDir, byId.workspaceName, byId.vcsKind)
      : this.globalRegistry.syncWorkspaceOpened(resolve(raw));
    const existing = this.entries.get(item.workspaceId);
    if (existing) {
      this.touch(item.workspaceId); this.promoteFocus(item.workspaceId);
      return { workspaceId: item.workspaceId, runtime: existing.runtime };
    }
    const runtime = new WorkspaceRuntime({
      ...this.runtimeOptions, workspaceDir: item.workspaceDir, workspaceId: item.workspaceId,
      ...(forcedDbPath ? { dbPath: forcedDbPath } : {}),
      globalVault: this.globalRegistry.vault, eventBus: this.eventBus,
      getGlobalSettings: () => this.globalRegistry.settings.getGlobalSettings(),
    });
    this.entries.set(item.workspaceId, {
      workspaceId: item.workspaceId, workspaceDir: item.workspaceDir, workspaceName: item.workspaceName,
      runtime, clients: new Set<string>(), lastActivityMs: Date.now(),
    });
    this.promoteFocus(item.workspaceId);
    this.publishWorkspaceEvent('workspace.opened', item.workspaceId, item.workspaceDir, item.workspaceName);
    return { workspaceId: item.workspaceId, runtime };
  }

  /** Returns the open {@link WorkspaceRuntime} for `workspaceId`, or `null` if not open. */
  get(workspaceId: string): WorkspaceRuntime | null { return this.entries.get(workspaceId)?.runtime ?? null; }

  /** Returns the most recently focused open {@link WorkspaceRuntime}, or `null` if none open. */
  getDefault(): WorkspaceRuntime | null {
    for (let i = this.focusOrder.length - 1; i >= 0; i--) {
      const entry = this.entries.get(this.focusOrder[i]);
      if (entry) return entry.runtime;
    }
    return null;
  }

  /** Marks an open workspace as the most recently focused workspace. */
  setFocused(workspaceId: string): void {
    if (!this.entries.has(workspaceId)) return;
    this.promoteFocus(workspaceId); this.touch(workspaceId);
  }

  /** Attaches a client (e.g. window ID) to `workspaceId`, detaching from any prior workspace. */
  attachClient(clientId: string, workspaceId: string): void {
    const id = clientId.trim();
    if (!id) throw new Error('Client ID must be non-empty');
    const prevId = this.clientWorkspace.get(id);
    if (prevId === workspaceId) { this.touch(workspaceId); return; }
    if (prevId) this.detachClient(id);
    const entry = this.entries.get(workspaceId);
    if (!entry) throw new Error(`Workspace is not open: ${workspaceId}`);
    entry.clients.add(id); this.clientWorkspace.set(id, workspaceId); this.touch(workspaceId);
  }

  /** Detaches a client from its currently attached workspace if any. */
  detachClient(clientId: string): void {
    const id = clientId.trim();
    const workspaceId = this.clientWorkspace.get(id);
    if (!workspaceId) return;
    this.clientWorkspace.delete(id);
    const entry = this.entries.get(workspaceId);
    if (entry) { entry.clients.delete(id); this.touch(workspaceId); }
  }

  /** Updates `lastActivityAt` for an open workspace to prevent premature idle eviction. */
  touch(workspaceId: string): void {
    const entry = this.entries.get(workspaceId);
    if (entry) entry.lastActivityMs = Date.now();
  }

  /** Lists live status summaries for all currently open workspaces. */
  listOpen(): PooledWorkspaceSummary[] {
    return [...this.entries.values()].map((e) => ({
      workspaceId: e.workspaceId, workspaceDir: e.workspaceDir, workspaceName: e.workspaceName,
      attachedClients: e.clients.size, ...this.getCounts(e), lastActivityAt: new Date(e.lastActivityMs).toISOString(),
    }));
  }

  /** Closes and removes idle workspaces with zero clients, turns, sub-agents, and background tasks. */
  evictIdle(nowMs = Date.now()): string[] {
    const evicted: string[] = [];
    for (const [workspaceId, entry] of [...this.entries.entries()]) {
      const { activeTurns, activeSubagents, activeBgTasks, activeSwarms } = this.getCounts(entry);
      if (
        entry.clients.size === 0 && activeTurns === 0 && activeSubagents === 0
        && activeBgTasks === 0 && activeSwarms === 0 && nowMs - entry.lastActivityMs >= this.idleTtlMs
      ) {
        this.removeEntry(workspaceId, entry);
        this.publishWorkspaceEvent('workspace.evicted', workspaceId, entry.workspaceDir, entry.workspaceName);
        evicted.push(workspaceId);
      }
    }
    return evicted;
  }

  /** Closes and removes a specific workspace from the pool; returns false if not open. */
  closeWorkspace(workspaceId: string): boolean {
    const entry = this.entries.get(workspaceId);
    if (!entry) return false;
    this.removeEntry(workspaceId, entry);
    this.publishWorkspaceEvent('workspace.closed', workspaceId, entry.workspaceDir, entry.workspaceName);
    return true;
  }

  /** Stops the eviction timer and closes all open workspace runtimes. */
  closeAll(): void {
    if (this.evictTimer) { clearInterval(this.evictTimer); this.evictTimer = null; }
    for (const [workspaceId, entry] of [...this.entries.entries()]) this.removeEntry(workspaceId, entry);
    this.clientWorkspace.clear(); this.focusOrder.length = 0;
  }

  private promoteFocus(workspaceId: string): void {
    const idx = this.focusOrder.indexOf(workspaceId);
    if (idx !== -1) this.focusOrder.splice(idx, 1);
    this.focusOrder.push(workspaceId);
  }

  private publishWorkspaceEvent(topic: string, workspaceId: string, workspaceDir: string, workspaceName: string): void {
    this.eventBus.publish({ topic, source: 'WorkspaceRuntimePool', workspaceId, payload: { workspaceId, workspaceDir, workspaceName } });
  }

  private getCounts(entry: PoolEntry): { activeTurns: number; activeSubagents: number; activeBgTasks: number; activeSwarms: number } {
    return {
      activeTurns: Math.max(0, this.getActiveTurnCount?.(entry.workspaceId) ?? 0),
      activeSubagents: entry.runtime.subagentManager.list().filter((r) => r.status === 'RUNNING').length,
      activeBgTasks: entry.runtime.backgroundTaskManager.list({ status: 'running' }).length,
      activeSwarms: entry.runtime.hasWorkspace ? entry.runtime.swarmOrchestrator.getActiveCount() : 0,
    };
  }

  private removeEntry(workspaceId: string, entry: PoolEntry): void {
    this.entries.delete(workspaceId);
    const idx = this.focusOrder.indexOf(workspaceId);
    if (idx !== -1) this.focusOrder.splice(idx, 1);
    for (const clientId of entry.clients) if (this.clientWorkspace.get(clientId) === workspaceId) this.clientWorkspace.delete(clientId);
    entry.clients.clear();
    try { entry.runtime.close(); } catch { /* ensure cleanup continues across remaining entries */ }
  }
}
