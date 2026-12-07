/**
 * @fileoverview IPC handlers for Phase 7 Starter Templates, Cron Schedules, and Runs Inbox.
 */
import type { AutomationsV2IpcChannelMap } from '../../ipc/automations-v2-contracts.ts';
import { STARTER_WORKFLOW_TEMPLATES } from '../automations/starter-templates.helper.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

type Channels = keyof AutomationsV2IpcChannelMap;
type TypedHandlers = {
  [K in Channels]: (req: AutomationsV2IpcChannelMap[K]['req']) => Promise<AutomationsV2IpcChannelMap[K]['res']>;
};

/** Builds typed IPC handlers for `automations:*` v2 template, schedule, and inbox channels. */
export function createAutomationsV2IpcHandlers(deps: {
  getRuntime: (workspaceId?: string) => WorkspaceRuntime;
  globalRegistry: GlobalRegistryService;
}): TypedHandlers {
  const resolveWsId = (wsId?: string) => {
    const rt = deps.getRuntime(wsId);
    return wsId?.trim() || (rt.hasWorkspace ? deps.globalRegistry.resolveWorkspaceId(rt.workspaceDir) : null) || rt.projectId || 'global';
  };

  return {
    'automations:listTemplates': async () => ({
      templates: STARTER_WORKFLOW_TEMPLATES.map((t) => ({ ...t, steps: t.steps.map((s) => ({ ...s })) })),
    }),

    'automations:installTemplate': async (req) => {
      const tpl = STARTER_WORKFLOW_TEMPLATES.find((t) => t.id === req.templateId);
      if (!tpl) throw new Error(`Unknown starter template "${req.templateId}"`);
      const rt = deps.getRuntime(req.workspaceId);
      const now = new Date().toISOString();
      const workflow = rt.automations.saveWorkflow({
        ...tpl,
        scope: rt.hasWorkspace ? 'workspace' : 'global',
        createdAt: now,
        updatedAt: now,
      });
      return { workflow };
    },

    'automations:listWorkflows': async (req) => ({
      workflows: deps.getRuntime(req?.workspaceId).automations.listWorkflows(req?.includeGlobal ?? true),
    }),

    'automations:getWorkflow': async (req) => ({
      workflow: deps.getRuntime(req.workspaceId).automations.getWorkflow(req.workflowId),
    }),

    'automations:saveWorkflow': async (req) => {
      const wf = req.workflow;
      if (!wf?.name?.trim()) throw new Error('Workflow name is required.');
      if (!Array.isArray(wf.steps) || wf.steps.length === 0) throw new Error('Workflow must contain at least one step.');
      const rt = deps.getRuntime(req.workspaceId);
      const scope = wf.scope || (rt.hasWorkspace ? 'workspace' : 'global');
      if (scope === 'workspace' && !rt.hasWorkspace) {
        throw new Error('Open a project workspace to save workspace-scoped workflows, or switch scope to "global".');
      }
      const now = new Date().toISOString();
      const saved = rt.automations.saveWorkflow({
        ...wf,
        id: wf.id?.trim() || `wf-${Date.now().toString(36)}`,
        name: wf.name.trim(),
        scope,
        createdAt: wf.createdAt || now,
        updatedAt: now,
      });
      return { workflow: saved };
    },

    'automations:listSchedules': async (req) => ({
      schedules: deps.globalRegistry.automationInbox.listSchedules(req?.workspaceId),
    }),

    'automations:upsertSchedule': async (req) => ({
      schedule: deps.globalRegistry.automationInbox.upsertSchedule({
        ...req,
        workspaceId: resolveWsId(req.workspaceId),
      }),
    }),

    'automations:deleteSchedule': async (req) => ({
      deleted: deps.globalRegistry.automationInbox.deleteSchedule(req.scheduleId),
    }),

    'automations:listInbox': async (req) => ({
      runs: deps.globalRegistry.automationInbox.listInbox(req),
    }),

    'automations:markInboxRead': async (req) => ({
      updated: deps.globalRegistry.automationInbox.markInboxRead(req.runId),
    }),

    'automations:runWorkflow': async (req) => {
      const rt = deps.getRuntime(req.workspaceId);
      return rt.automations.invokeWorkflow(req.workflowId, { input: req.input, nodeId: req.nodeId });
    },
  };
}
