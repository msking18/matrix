/**
 * @fileoverview Typed IPC contracts and normalized task view for Matrix's built-in
 * Agent Task System (`agentTasks:*`), distinct from background-shell `tasks:*` channels.
 */
import type {
  SetTaskItemInput,
  TaskOwnerKind,
  TaskPatchInput,
  TaskStatus,
} from '../../../../packages/storage/src/repositories/workspace-tasks-graph.helper.ts';

/** Execution mode of an agent task list. */
export type AgentTaskMode = 'project' | 'quick_chat';
// DEV_COMPAT(MX-141): remove legacy 'impromptu' input alias before v1.0.0 release
export type AgentTaskModeInput = 'project' | 'quick_chat' | 'impromptu';

/** Normalized lifecycle status shared by Project and Quick Chat tasks. */
export type AgentTaskStatus = TaskStatus;

/** Normalized task view returned to the Renderer across Project and Quick Chat modes. */
export interface AgentTaskView {
  id: string;
  mode: AgentTaskMode;
  projectId: string | null;
  nodeId: string | null;
  conversationId: string | null;
  parentTaskId: string | null;
  title: string;
  description: string;
  status: AgentTaskStatus;
  ownerKind: TaskOwnerKind;
  ownerId: string | null;
  sortOrder: number;
  resultSummary: string | null;
  sourceKind: string | null;
  sourceId: string | null;
  blockedBy: string[];
  isReady: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/** Input payload for `agentTasks:create`. */
export interface AgentTaskCreateInput {
  mode: AgentTaskModeInput;
  workspaceId?: string;
  nodeId?: string | null;
  conversationId?: string;
  task?: SetTaskItemInput;
  id?: string;
  parentTaskId?: string | null;
  title?: string;
  description?: string;
  status?: AgentTaskStatus;
  ownerKind?: TaskOwnerKind;
  ownerId?: string | null;
  sortOrder?: number;
  resultSummary?: string | null;
  blockedBy?: string[];
}

/** Input payload for `agentTasks:update`. */
export interface AgentTaskUpdateInput extends TaskPatchInput {
  mode: AgentTaskModeInput;
  workspaceId?: string;
  nodeId?: string | null;
  conversationId?: string;
  taskId: string;
  patch?: TaskPatchInput;
}

/** Allowlisted IPC channel names for the Agent Task System. */
export const AGENT_TASKS_IPC_CHANNELS = [
  'agentTasks:list',
  'agentTasks:set',
  'agentTasks:create',
  'agentTasks:update',
  'agentTasks:reorder',
  'agentTasks:delete',
  'agentTasks:cloneForBranch',
] as const;

/** Typed IPC request/response map for `agentTasks:*` channels. */
export interface AgentTasksIpcChannelMap {
  'agentTasks:list': {
    req: {
      mode: AgentTaskModeInput;
      workspaceId?: string;
      nodeId?: string | null;
      conversationId?: string;
      scope?: 'node' | 'workspace';
      status?: AgentTaskStatus | AgentTaskStatus[];
    };
    res: { tasks: AgentTaskView[] };
  };
  'agentTasks:set': {
    req: {
      mode: AgentTaskModeInput;
      workspaceId?: string;
      nodeId?: string | null;
      conversationId?: string;
      tasks: SetTaskItemInput[];
    };
    res: { tasks: AgentTaskView[] };
  };
  'agentTasks:create': {
    req: AgentTaskCreateInput;
    res: { task: AgentTaskView; tasks: AgentTaskView[] };
  };
  'agentTasks:update': {
    req: AgentTaskUpdateInput;
    res: { task: AgentTaskView; tasks: AgentTaskView[] };
  };
  'agentTasks:reorder': {
    req: {
      mode: AgentTaskModeInput;
      workspaceId?: string;
      nodeId?: string | null;
      conversationId?: string;
      orderedIds: string[];
    };
    res: { tasks: AgentTaskView[] };
  };
  'agentTasks:delete': {
    req: {
      mode: AgentTaskModeInput;
      workspaceId?: string;
      nodeId?: string | null;
      conversationId?: string;
      taskId: string;
    };
    res: { deleted: boolean; taskId: string; tasks: AgentTaskView[] };
  };
  'agentTasks:cloneForBranch': {
    req: {
      mode?: 'project';
      workspaceId?: string;
      sourceNodeId: string;
      targetNodeId: string;
      sourceKind?: string;
    };
    res: { tasks: AgentTaskView[] };
  };
}
