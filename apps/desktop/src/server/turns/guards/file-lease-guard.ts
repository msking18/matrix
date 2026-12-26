/**
 * @fileoverview Shared-tree file-lease collision guard preventing silent concurrent overwrites
 * across parallel project nodes via `ToolApprovalBroker` prompts and shell diff checks.
 */
import { relative, resolve } from 'node:path';
import type { DaemonEventBus } from '../../daemon/daemon-event-bus.ts';
import type { ToolApprovalBroker } from './tool-approval-broker.ts';

/** Active edit lease held by a running turn on a workspace-relative file. */
export interface FileLeaseClaim {
  workspaceId: string;
  filePath: string;
  runId: string;
  nodeId: string;
  acquiredAt: string;
}

/** Outcome returned by {@link FileLeaseGuard.claimForEdit}. */
export interface FileLeaseClaimResult {
  allowed: boolean;
  action: 'claimed' | 'wait' | 'proceed' | 'fork_worktree' | 'denied';
  holder?: FileLeaseClaim;
}

function normalizeLeasePath(workspaceDir: string, filePath: string): { display: string; key: string } {
  const raw = filePath.trim().replace(/\\/g, '/');
  let display = raw.replace(/^\.\//, '');
  if (workspaceDir && raw && !raw.startsWith('@ext/')) {
    const root = resolve(workspaceDir);
    const abs = resolve(root, raw);
    const rel = relative(root, abs).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..')) display = rel;
  }
  const key = process.platform === 'win32' ? display.toLowerCase() : display;
  return { display, key };
}

/** Tracks per-workspace active file-edit leases across concurrent runs in shared-tree mode. */
export class FileLeaseGuard {
  private readonly approvalBroker?: ToolApprovalBroker;
  private readonly eventBus?: DaemonEventBus;
  private readonly leases = new Map<string, FileLeaseClaim>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(approvalBroker?: ToolApprovalBroker, eventBus?: DaemonEventBus) {
    this.approvalBroker = approvalBroker;
    this.eventBus = eventBus;
  }

  private grantClaim(leaseKey: string, workspaceId: string, filePath: string, runId: string, nodeId: string): void {
    this.leases.set(leaseKey, { workspaceId, filePath, runId, nodeId, acquiredAt: new Date().toISOString() });
  }

  /** Claims a shared-tree file for editing or prompts the user on cross-run conflict. */
  async claimForEdit(params: {
    workspaceId: string; workspaceDir: string; filePath: string; runId: string; nodeId: string;
    signal?: AbortSignal; emitStatus?: (payload: Record<string, unknown>) => void;
  }): Promise<FileLeaseClaimResult> {
    const { display, key } = normalizeLeasePath(params.workspaceDir, params.filePath);
    const leaseKey = `${params.workspaceId}::${key}`;
    const existing = this.leases.get(leaseKey);
    if (!existing || existing.runId === params.runId) {
      if (!existing) this.grantClaim(leaseKey, params.workspaceId, display, params.runId, params.nodeId);
      return { allowed: true, action: 'claimed' };
    }

    this.eventBus?.publish({
      topic: 'file_lease.conflict', source: 'file-lease-guard', workspaceId: params.workspaceId,
      payload: { filePath: display, holder: existing, requester: { runId: params.runId, nodeId: params.nodeId } },
    });
    if (!this.approvalBroker) return { allowed: false, action: 'denied', holder: existing };

    const { approval, decision } = this.approvalBroker.requestApproval({
      workspaceId: params.workspaceId, runId: params.runId, nodeId: params.nodeId, capability: 'fileWrite',
      toolName: 'file_lease_guard', targetPreview: `${display} (held by node ${existing.nodeId})`,
      conflictKind: 'file_lease', interactive: true, signal: params.signal,
    });
    params.emitStatus?.({ state: 'TOOL_APPROVAL_REQUIRED', ...approval });
    const res = await decision;
    params.emitStatus?.({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: res.approved, ...(res.action ? { action: res.action } : {}), alwaysAllow: Boolean(res.alwaysAllow), reason: res.reason });
    if (!res.approved || res.action === 'deny') return { allowed: false, action: 'denied', holder: existing };
    if (res.action === 'fork_worktree') return { allowed: false, action: 'fork_worktree', holder: existing };
    if (res.action === 'wait') return this.waitForLease(leaseKey, display, params, existing);
    return { allowed: true, action: 'proceed', holder: existing };
  }

  private async waitForLease(
    leaseKey: string, displayPath: string,
    params: { workspaceId: string; runId: string; nodeId: string; signal?: AbortSignal }, initialHolder: FileLeaseClaim,
  ): Promise<FileLeaseClaimResult> {
    while (true) {
      if (params.signal?.aborted) return { allowed: false, action: 'denied', holder: this.leases.get(leaseKey) ?? initialHolder };
      const holder = this.leases.get(leaseKey);
      if (!holder || holder.runId === params.runId) {
        if (!holder) this.grantClaim(leaseKey, params.workspaceId, displayPath, params.runId, params.nodeId);
        return { allowed: true, action: 'wait' };
      }
      await new Promise<void>((resolveWait) => {
        const set = this.waiters.get(leaseKey) ?? new Set();
        const done = () => {
          set.delete(done);
          if (set.size === 0) this.waiters.delete(leaseKey);
          params.signal?.removeEventListener('abort', done);
          resolveWait();
        };
        set.add(done);
        this.waiters.set(leaseKey, set);
        params.signal?.addEventListener('abort', done, { once: true });
      });
    }
  }

  /** Checks paths modified by a shell command against active leases held by other runs. */
  checkShellDiffCollisions(params: {
    workspaceId: string; workspaceDir: string; modifiedPaths: string[]; runId: string; nodeId: string;
  }): FileLeaseClaim[] {
    const collisions: FileLeaseClaim[] = [], seen = new Set<string>();
    for (const rawPath of params.modifiedPaths) {
      const { key } = normalizeLeasePath(params.workspaceDir, rawPath);
      const leaseKey = `${params.workspaceId}::${key}`;
      if (seen.has(leaseKey)) continue;
      seen.add(leaseKey);
      const claim = this.leases.get(leaseKey);
      if (claim && claim.runId !== params.runId) collisions.push(claim);
    }
    if (collisions.length > 0) {
      this.eventBus?.publish({
        topic: 'file_lease.shell_collision', source: 'file-lease-guard', workspaceId: params.workspaceId,
        payload: { runId: params.runId, nodeId: params.nodeId, modifiedPaths: params.modifiedPaths, collisions },
      });
    }
    return collisions;
  }

  /** Releases all leases held by `runId` and wakes any waiting runs. */
  releaseRun(runId: string): void {
    const releasedKeys: string[] = [];
    for (const [leaseKey, claim] of this.leases.entries()) {
      if (claim.runId === runId) {
        this.leases.delete(leaseKey);
        releasedKeys.push(leaseKey);
      }
    }
    for (const leaseKey of releasedKeys) {
      const waiting = this.waiters.get(leaseKey);
      if (!waiting) continue;
      for (const wake of [...waiting]) wake();
    }
  }

  /** Lists all active file leases scoped to `workspaceId`. */
  listActiveLeases(workspaceId: string): FileLeaseClaim[] {
    return [...this.leases.values()].filter((claim) => claim.workspaceId === workspaceId);
  }
}
