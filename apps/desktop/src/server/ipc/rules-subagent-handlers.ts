/**
 * @fileoverview IPC handler factory for Rules CRUD (`rules:*`) and Sub-Agent
 * lifecycle/revert/interactive chat (`subagent:*`) channels.
 */
import type { RulesSubagentIpcChannelMap } from '../../ipc/rules-subagent-contracts.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

/** Dependencies injected into {@link createRulesSubagentHandlers}. */
export interface RulesSubagentHandlerDeps {
  getRuntime: () => WorkspaceRuntime;
  turnRunner: {
    sendSubAgentMessage(subagentId: string, prompt: string): Promise<RulesSubagentIpcChannelMap['subagent:sendMessage']['res']>;
  };
}

type TypedHandlers = {
  [K in keyof RulesSubagentIpcChannelMap]: (req: RulesSubagentIpcChannelMap[K]['req']) => Promise<RulesSubagentIpcChannelMap[K]['res']>;
};

/** Builds typed IPC handlers for `rules:*` CRUD and `subagent:*` lifecycle operations. */
export function createRulesSubagentHandlers(deps: RulesSubagentHandlerDeps): TypedHandlers {
  const { getRuntime, turnRunner } = deps;
  return {
    'rules:upsert': async (req) => {
      const r = getRuntime().rulesManager.upsertRule(req);
      return { ok: true, path: r.path, slug: r.slug ?? req.slug, scope: req.scope };
    },
    'rules:delete': async (req) => {
      const r = getRuntime().rulesManager.deleteRule(req);
      return { ok: true, deleted: r.deleted, path: r.rulePath };
    },
    'rules:read': async (req) => getRuntime().rulesManager.readRule(req),
    'subagent:list': async (req) => ({ runs: getRuntime().subagentManager.list(req?.parentNodeId, req?.includeTerminal) }),
    'subagent:get': async (req) => ({ run: getRuntime().subagentManager.get(req.subagentId) }),
    'subagent:dismiss': async (req) => ({ dismissed: getRuntime().subagentManager.dismiss(req.subagentId) }),
    'subagent:cancel': async (req) => {
      const rt = getRuntime();
      return rt.subagentManager.cancel(req.subagentId, {
        revert: req.revert,
        workspaceDir: rt.workspaceDir || undefined,
        provRepo: rt.hasWorkspace ? rt.provRepo : undefined,
        projectId: rt.projectId || undefined,
      });
    },
    'subagent:revert': async (req) => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      return rt.subagentManager.revert(req.subagentId, {
        workspaceDir: rt.workspaceDir,
        provRepo: rt.provRepo,
        projectId: rt.projectId,
      });
    },
    'subagent:sendMessage': async (req) => turnRunner.sendSubAgentMessage(req.subagentId, req.prompt),
    'tasks:list': async (req) => ({ tasks: getRuntime().backgroundTaskManager.list(req) }),
    'tasks:get': async (req) => ({ task: getRuntime().backgroundTaskManager.get(req.taskId) }),
    'tasks:kill': async (req) => ({ killed: getRuntime().backgroundTaskManager.kill(req.taskId) }),
    'tasks:clear': async (req) => ({ cleared: getRuntime().backgroundTaskManager.clear(req?.status) }),
  };
}
