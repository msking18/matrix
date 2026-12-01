/**
 * @fileoverview Interactive inline tool-approval broker pausing `ask`-gated tool calls
 * until the user clicks Approve Once, Always Allow, or Deny in the Node Harness UI.
 */
import { randomUUID } from 'node:crypto';
import type { WorkspacePermissions } from '../workspace/workspace-settings-store.ts';

/** Capability key mapped from an agent tool invocation. */
export type ToolCapability = keyof WorkspacePermissions;
/** Blanket permission scope surfaced to the UI approval card. */
export type PermissionScope = 'workspace' | 'external_folder' | 'impromptu_folder' | 'shell';

/** Pending tool-approval request surfaced to the chat UI. */
export interface PendingToolApproval {
  approvalId: string;
  runId: string;
  nodeId: string;
  mode?: 'project' | 'impromptu';
  conversationId?: string;
  capability: ToolCapability;
  toolName: string;
  targetPreview: string;
  folderPath?: string;
  permissionScope?: PermissionScope;
  workingDir?: string;
  isDefaultTempDir?: boolean;
  createdAt: string;
}

/** Decision submitted by the user via `orchestrator:resolveToolApproval`. */
export interface ToolApprovalDecision {
  approved: boolean;
  alwaysAllow?: boolean;
  workingDir?: string;
  reason?: string;
}

interface PendingEntry {
  info: PendingToolApproval;
  resolve: (decision: ToolApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
}

const APPROVAL_TIMEOUT_MS = 120_000;

/** Maps an agent tool name to its `WorkspacePermissions` capability bucket. */
export function mapToolToCapability(toolName: string): ToolCapability | null {
  const n = toolName.trim();
  if (n === 'read_file' || n === 'list_files' || n === 'search_files' || n === 'read_mcp_resource') return 'fileRead';
  if (n === 'write_file' || n === 'edit_file' || n === 'multi_edit' || n === 'move_file' || n === 'delete_file') return 'fileWrite';
  if (n === 'run_shell' || n === 'start_background_command' || n === 'kill_background_task') return 'terminalExec';
  if (n === 'spawn_subagent' || n === 'cancel_subagent' || n === 'revert_subagent') return 'subAgentSpawn';
  if (n === 'run_code' || n === 'call_mcp_tool' || n.startsWith('mcp:') || n.includes('__')) return 'codeExec';
  return null;
}

/** Coordinates pending inline tool approval promises across active turn runs. */
export class ToolApprovalBroker {
  private readonly pending = new Map<string, PendingEntry>();

  /** Requests interactive approval and awaits user decision, abort, or timeout. */
  requestApproval(params: {
    runId: string;
    nodeId: string;
    mode?: 'project' | 'impromptu';
    conversationId?: string;
    capability: ToolCapability;
    toolName: string;
    targetPreview: string;
    folderPath?: string;
    permissionScope?: PermissionScope;
    workingDir?: string;
    isDefaultTempDir?: boolean;
    signal?: AbortSignal;
  }): { approval: PendingToolApproval; decision: Promise<ToolApprovalDecision> } {
    const approval: PendingToolApproval = {
      approvalId: `appr-${randomUUID().slice(0, 12)}`,
      runId: params.runId,
      nodeId: params.nodeId,
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
      ...(params.conversationId !== undefined ? { conversationId: params.conversationId } : {}),
      capability: params.capability,
      toolName: params.toolName,
      targetPreview: params.targetPreview.slice(0, 220),
      ...(params.folderPath !== undefined ? { folderPath: params.folderPath } : {}),
      ...(params.permissionScope !== undefined ? { permissionScope: params.permissionScope } : {}),
      ...(params.workingDir !== undefined ? { workingDir: params.workingDir } : {}),
      ...(params.isDefaultTempDir !== undefined ? { isDefaultTempDir: params.isDefaultTempDir } : {}),
      createdAt: new Date().toISOString(),
    };
    if (params.signal?.aborted) {
      return { approval, decision: Promise.resolve({ approved: false, reason: 'Turn aborted.' }) };
    }
    const decision = new Promise<ToolApprovalDecision>((resolvePromise) => {
      const cleanup = (entry: PendingEntry) => {
        clearTimeout(entry.timer);
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
        this.pending.delete(approval.approvalId);
      };
      const entry: PendingEntry = {
        info: approval,
        signal: params.signal,
        resolve: (d) => { cleanup(entry); resolvePromise(d); },
        timer: setTimeout(() => { cleanup(entry); resolvePromise({ approved: false, reason: 'Approval request timed out (120s).' }); }, APPROVAL_TIMEOUT_MS),
      };
      entry.timer.unref?.();
      if (params.signal) {
        entry.onAbort = () => { cleanup(entry); resolvePromise({ approved: false, reason: 'Turn aborted.' }); };
        params.signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.pending.set(approval.approvalId, entry);
    });
    return { approval, decision };
  }

  /** Resolves a pending approval request by ID; returns its metadata if found. */
  resolveApproval(approvalId: string, decision: ToolApprovalDecision): PendingToolApproval | null {
    const entry = this.pending.get(approvalId);
    if (!entry) return null;
    const info = entry.info;
    entry.resolve(decision);
    return info;
  }

  /** Rejects all pending approvals belonging to `runId`. */
  rejectForRun(runId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.info.runId === runId) entry.resolve({ approved: false, reason: 'Run ended.' });
    }
  }

  /** Rejects every pending approval across all runs. */
  rejectAll(): void {
    for (const entry of [...this.pending.values()]) {
      entry.resolve({ approved: false, reason: 'Workspace closed or aborted.' });
    }
  }

  /** Lists active pending approvals, optionally filtered by `nodeId`. */
  listPending(nodeId?: string): PendingToolApproval[] {
    return [...this.pending.values()]
      .map((e) => e.info)
      .filter((i) => !nodeId || i.nodeId === nodeId);
  }
}
