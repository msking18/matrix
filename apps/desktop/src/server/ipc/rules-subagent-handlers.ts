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
    'subagent:get': async (req) => {
      const rt = getRuntime();
      const existing = rt.subagentManager.get(req.subagentId);
      if (existing) return { run: existing };
      if (rt.hasWorkspace && rt.projectId && rt.swarmArtifactStore) {
        const art = rt.swarmArtifactStore.readLatestAgentOutput(rt.projectId, req.subagentId, { offset: 0, limit: 16000 });
        if (art.ok) {
          const title = art.title || req.subagentId;
          return {
            run: {
              subagentId: req.subagentId, parentNodeId: '', role: 'subagent', provider: 'openrouter', modelId: 'archived',
              task: title, status: 'COMPLETED', checkpointId: `ckpt-${req.subagentId}`, editedFiles: [],
              totalTokens: 0, costUsd: 0, summary: art.content, reasoningText: '', reverted: false, dismissed: true,
              outputArtifactId: art.artifactId, steps: [],
              messages: [{ role: 'user', content: title, createdAt: '' }, { role: 'assistant', content: art.content, createdAt: '' }],
              createdAt: '',
            },
          };
        }
      }
      return { run: null };
    },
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
    'console:getState': async () => getRuntime().workspaceConsole.getState(),
    'console:exec': async (req) => getRuntime().workspaceConsole.exec(req.command, { background: req.background }),
    'console:stdin': async (req) => getRuntime().workspaceConsole.writeStdin(req.input),
    'console:interrupt': async () => getRuntime().workspaceConsole.interrupt(),
    'console:clear': async () => getRuntime().workspaceConsole.clear(),
  };
}
