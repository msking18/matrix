/**
 * @fileoverview IPC contracts for Phase 7 (`#7`) Starter Templates, Cron Schedules, and Runs Inbox.
 */
import type {
  AutomationInboxRun,
  AutomationIsolationMode,
  AutomationScheduleRecord,
  MissedRunPolicy,
  WorkflowDefinition,
} from '../../../../packages/shared-types/src/index.ts';
import type { WorkflowRunResult } from '../server/automations/workflow-runner.ts';

export interface AutomationsV2IpcChannelMap {
  'automations:listTemplates': { req: undefined; res: { templates: WorkflowDefinition[] } };
  'automations:installTemplate': { req: { templateId: string; workspaceId?: string }; res: { workflow: WorkflowDefinition } };
  'automations:listWorkflows': { req: { workspaceId?: string; includeGlobal?: boolean } | undefined; res: { workflows: WorkflowDefinition[] } };
  'automations:getWorkflow': { req: { workflowId: string; workspaceId?: string }; res: { workflow: WorkflowDefinition | null } };
  'automations:saveWorkflow': { req: { workflow: WorkflowDefinition; workspaceId?: string }; res: { workflow: WorkflowDefinition } };
  'automations:listSchedules': { req: { workspaceId?: string } | undefined; res: { schedules: AutomationScheduleRecord[] } };
  'automations:upsertSchedule': {
    req: {
      id?: string; workspaceId?: string; workflowId: string; name: string; cronExpr: string; timezone?: string;
      enabled?: boolean; missedRunPolicy?: MissedRunPolicy; isolation?: AutomationIsolationMode; maxBudgetUsd?: number;
    };
    res: { schedule: AutomationScheduleRecord };
  };
  'automations:deleteSchedule': { req: { scheduleId: string }; res: { deleted: boolean } };
  'automations:listInbox': { req: { workspaceId?: string; unreadOnly?: boolean; limit?: number } | undefined; res: { runs: AutomationInboxRun[] } };
  'automations:markInboxRead': { req: { runId: string }; res: { updated: boolean } };
  'automations:runWorkflow': { req: { workflowId: string; input?: string; nodeId?: string; workspaceId?: string }; res: WorkflowRunResult };
  'automations:promoteRunToChat': {
    req: { runId?: string; workflowName?: string; summary?: string; workspaceId?: string; target?: 'project' | 'quick_chat' };
    res: { mode: 'project' | 'quick_chat'; workspaceId?: string; nodeId?: string; conversationId?: string; title: string };
  };
}
