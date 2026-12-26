/**
 * @fileoverview Interactive & unattended tool-approval broker pausing `ask`-gated tool calls
 * with workspace scoping, atomic first-wins resolution, and DaemonEventBus broadcasts.
 */
import { randomUUID } from 'node:crypto';
import type { DaemonEventBus } from '../../daemon/daemon-event-bus.ts';
import type { WorkspacePermissions } from '../../workspace/workspace-settings-store.ts';

/** Capability key mapped from an agent tool invocation. */
export type ToolCapability = keyof WorkspacePermissions;
/** Blanket permission scope surfaced to the UI approval card. */
export type PermissionScope = 'workspace' | 'external_folder' | 'quick_chat_folder' | 'shell';

/** Option item presented in a mid-turn `ask_user` clarification prompt. */
export interface AskUserOption {
  label: string;
  description?: string;
}

/** Structured payload for a mid-turn `ask_user` question card. */
export interface AskUserPayload {
  question: string;
  context?: string;
  options?: AskUserOption[];
  allowFreeText?: boolean;
  multiSelect?: boolean;
  placeholder?: string;
}

/** Pending tool-approval request surfaced to the chat UI and event bus. */
export interface PendingToolApproval {
  approvalId: string;
  workspaceId?: string;
  runId: string;
  nodeId: string;
  mode?: 'project' | 'quick_chat' | 'impromptu'; // DEV_COMPAT(MX-141)
  conversationId?: string;
  capability: ToolCapability;
  toolName: string;
  targetPreview: string;
  conflictKind?: 'capability' | 'file_lease' | 'cold_resume' | 'ask_user';
  askPayload?: AskUserPayload;
  folderPath?: string;
  permissionScope?: PermissionScope;
  workingDir?: string;
  isDefaultTempDir?: boolean;
  createdAt: string;
}

/** Decision submitted by a window/CLI client via approval resolution. */
export interface ToolApprovalDecision {
  approved: boolean;
  action?: 'approve' | 'deny' | 'wait' | 'proceed' | 'fork_worktree' | 'compact' | 'full' | 'answer' | 'skip';
  alwaysAllow?: boolean;
  workingDir?: string;
  reason?: string;
  answer?: string;
  selectedOptions?: string[];
}

/** Parameters accepted by `ToolApprovalBroker.requestApproval`. */
export interface ToolApprovalRequest {
  workspaceId?: string;
  runId: string;
  nodeId: string;
  mode?: 'project' | 'quick_chat' | 'impromptu'; // DEV_COMPAT(MX-141)
  conversationId?: string;
  capability: ToolCapability;
  toolName: string;
  targetPreview: string;
  conflictKind?: 'capability' | 'file_lease' | 'cold_resume' | 'ask_user';
  askPayload?: AskUserPayload;
  folderPath?: string;
  permissionScope?: PermissionScope;
  workingDir?: string;
  isDefaultTempDir?: boolean;
  interactive?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface PendingEntry {
  info: PendingToolApproval;
  resolve: (decision: ToolApprovalDecision) => void;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
}

const APPROVAL_TIMEOUT_MS = 120_000;
const UNATTENDED_TIMEOUT_MS = 30_000;

/** Maps an agent tool name to its `WorkspacePermissions` capability bucket. */
export function mapToolToCapability(toolName: string): ToolCapability | null {
  const n = toolName.trim();
  if (n === 'read_file' || n === 'inspect_image' || n === 'list_files' || n === 'search_files' || n === 'read_mcp_resource' || n === 'get_diagnostics' || n === 'git_status' || n === 'git_diff') return 'fileRead';
  if (n === 'write_file' || n === 'edit_file' || n === 'multi_edit' || n === 'move_file' || n === 'delete_file' || n === 'git_commit') return 'fileWrite';
  if (n === 'run_shell' || n === 'start_background_command' || n === 'kill_background_task') return 'terminalExec';
  if (n === 'spawn_subagent' || n === 'cancel_subagent' || n === 'revert_subagent' || n === 'spawn_swarm' || n === 'cancel_swarm' || n === 'resolve_swarm_conflict') return 'subAgentSpawn';
  if (n === 'run_code' || n === 'call_mcp_tool' || n === 'get_mcp_prompt' || n.startsWith('mcp:') || n.includes('__')) return 'codeExec';
  return null;
}

/** Coordinates pending tool approval promises with atomic cross-window resolution. */
export class ToolApprovalBroker {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly eventBus?: DaemonEventBus;

  constructor(eventBus?: DaemonEventBus) {
    this.eventBus = eventBus;
  }

  /** Requests approval and awaits user decision, abort, or (when non-interactive) timeout. */
  requestApproval(params: ToolApprovalRequest): { approval: PendingToolApproval; decision: Promise<ToolApprovalDecision> } {
    const approval: PendingToolApproval = {
      approvalId: `appr-${randomUUID().slice(0, 12)}`,
      ...(params.workspaceId !== undefined ? { workspaceId: params.workspaceId } : {}),
      runId: params.runId,
      nodeId: params.nodeId,
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
      ...(params.conversationId !== undefined ? { conversationId: params.conversationId } : {}),
      capability: params.capability,
      toolName: params.toolName,
      targetPreview: params.targetPreview.slice(0, 220),
      ...(params.conflictKind !== undefined ? { conflictKind: params.conflictKind } : {}),
      ...(params.askPayload !== undefined ? { askPayload: params.askPayload } : {}),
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
      const entry: PendingEntry = { info: approval, signal: params.signal, resolve: resolvePromise };
      if (params.interactive !== true) {
        const rawMs = params.timeoutMs ?? (params.interactive === false ? UNATTENDED_TIMEOUT_MS : APPROVAL_TIMEOUT_MS);
        const ms = Math.max(1, Math.floor(rawMs));
        entry.timer = setTimeout(() => {
          this.settleEntry(approval.approvalId, { approved: false, reason: `Approval request timed out (${ms}ms).` });
        }, ms);
        entry.timer.unref?.();
      }
      if (params.signal) {
        entry.onAbort = () => { this.settleEntry(approval.approvalId, { approved: false, reason: 'Turn aborted.' }); };
        params.signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.pending.set(approval.approvalId, entry);
    });
    this.eventBus?.publish({
      topic: 'approval.required',
      source: 'tool-approval-broker',
      ...(approval.workspaceId !== undefined ? { workspaceId: approval.workspaceId } : {}),
      payload: { ...approval },
    });
    return { approval, decision };
  }

  private settleEntry(approvalId: string, decision: ToolApprovalDecision): PendingToolApproval | null {
    const entry = this.pending.get(approvalId);
    if (!entry) return null;
    this.pending.delete(approvalId);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    entry.resolve(decision);
    this.eventBus?.publish({
      topic: 'approval.resolved',
      source: 'tool-approval-broker',
      ...(entry.info.workspaceId !== undefined ? { workspaceId: entry.info.workspaceId } : {}),
      payload: { approvalId: entry.info.approvalId, approved: decision.approved, decision, approval: entry.info },
    });
    return entry.info;
  }

  /** Atomically resolves a pending approval (first caller wins across windows). */
  resolveApprovalAtomic(approvalId: string, decision: ToolApprovalDecision): { resolved: boolean; approval: PendingToolApproval | null } {
    const approval = this.settleEntry(approvalId, decision);
    return approval ? { resolved: true, approval } : { resolved: false, approval: null };
  }

  /** Legacy wrapper around `resolveApprovalAtomic` preserving existing caller contract. */
  resolveApproval(approvalId: string, decision: ToolApprovalDecision): PendingToolApproval | null {
    return this.resolveApprovalAtomic(approvalId, decision).approval;
  }

  /** Rejects all pending approvals belonging to `runId`. */
  rejectForRun(runId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.info.runId === runId) this.settleEntry(entry.info.approvalId, { approved: false, reason: 'Run ended.' });
    }
  }

  /** Rejects every pending approval across all runs. */
  rejectAll(): void {
    for (const entry of [...this.pending.values()]) {
      this.settleEntry(entry.info.approvalId, { approved: false, reason: 'Workspace closed or aborted.' });
    }
  }

  /** Lists active pending approvals, optionally scoped by `workspaceId`. */
  listPending(workspaceId?: string): PendingToolApproval[] {
    return [...this.pending.values()].map((e) => e.info).filter((i) => !workspaceId || i.workspaceId === workspaceId);
  }
}
