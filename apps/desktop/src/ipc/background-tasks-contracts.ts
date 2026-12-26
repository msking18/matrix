/**
 * @fileoverview Typed IPC contracts and records for persistent Background Tasks
 * (long-running shell commands and delegated sub-agent runs).
 */

/** Lifecycle status of a tracked background task. */
export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'killed';

/** Category of tracked background task. */
export type BackgroundTaskKind = 'shell' | 'subagent';

/** Serializable metadata and output tail for a tracked background task. */
export interface BackgroundTaskRecord {
  id: string;
  kind: BackgroundTaskKind;
  command: string;
  title: string;
  cwd: string;
  status: BackgroundTaskStatus;
  pid?: number;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  stdoutTail?: string;
  stderrTail?: string;
  nodeId?: string;
  subagentId?: string;
  isBackground?: boolean;
}

/** Optional filter criteria for `tasks:list`. */
export interface BackgroundTaskFilter {
  status?: BackgroundTaskStatus;
  kind?: BackgroundTaskKind;
  nodeId?: string;
}

/** Event channel name emitted when background task state changes. */
export const BACKGROUND_TASKS_CHANGED_EVENT = 'tasks:changed' as const;

/** Snapshot payload emitted on `tasks:changed`. */
export interface BackgroundTasksChangedPayload {
  tasks: BackgroundTaskRecord[];
}

/** Allowlisted IPC channel names for background task management. */
export const BACKGROUND_TASK_IPC_CHANNELS = [
  'tasks:list',
  'tasks:get',
  'tasks:kill',
  'tasks:clear',
  'console:getState',
  'console:exec',
  'console:stdin',
  'console:interrupt',
  'console:clear',
] as const;

/** One streamed chunk inside the interactive Workspace Console. */
export interface WorkspaceConsoleChunk {
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

/** Serializable snapshot of the interactive Workspace Console. */
export interface WorkspaceConsoleState {
  workspaceDir: string;
  cwd: string;
  running: boolean;
  activeCommand: string | null;
  pid: number | null;
  history: string[];
  chunks: WorkspaceConsoleChunk[];
}

/** Typed IPC request/response map for background task and console channels. */
export interface BackgroundTasksIpcChannelMap {
  'tasks:list': { req: BackgroundTaskFilter | undefined; res: { tasks: BackgroundTaskRecord[] } };
  'tasks:get': { req: { taskId: string }; res: { task: BackgroundTaskRecord | null } };
  'tasks:kill': { req: { taskId: string }; res: { ok: boolean; killed: boolean; taskId: string } };
  'tasks:clear': { req: { status?: BackgroundTaskStatus } | undefined; res: { ok: boolean; cleared: number } };
  'console:getState': { req: undefined; res: WorkspaceConsoleState };
  'console:exec': { req: { command: string; background?: boolean }; res: WorkspaceConsoleState & { ok: boolean; taskId?: string } };
  'console:stdin': { req: { input: string }; res: { ok: boolean } };
  'console:interrupt': { req: undefined; res: { ok: boolean; interrupted: boolean } };
  'console:clear': { req: undefined; res: WorkspaceConsoleState };
}

/** Renderer-facing API surface for background task inspection and control. */
export interface BackgroundTasksApi {
  listTasks(filter?: BackgroundTaskFilter): Promise<{ tasks: BackgroundTaskRecord[] }>;
  getTask(taskId: string): Promise<{ task: BackgroundTaskRecord | null }>;
  killTask(taskId: string): Promise<{ ok: boolean; killed: boolean; taskId: string }>;
  clearTasks(status?: BackgroundTaskStatus): Promise<{ ok: boolean; cleared: number }>;
}
