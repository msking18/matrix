/**
 * @fileoverview Builds the full `DesktopIpcDependencies['workbench']` channel map
 * spanning workspace runtime rebinding, Launchpad, impromptu chats, SSE turns, and CRUD.
 */
import type { DesktopIpcDependencies } from '../../main/ipc-router.ts';
import type { StartTurnInput, StartTurnResult, WorkbenchIpcChannelMap } from '../../ipc/ipc-contracts.ts';
import type { FsDialogService } from '../workspace/fs-dialog-service.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { promoteImpromptuToProject } from '../registry/impromptu-promote.ts';
import { openOrCreateProjectWorkspace } from '../project/project-init-helper.ts';
import { createCustomizationsIpcHandlers } from './customizations-ipc-handlers.ts';
import { createImportIpcHandlers } from './import-ipc-handlers.ts';
import { createRulesSubagentHandlers } from './rules-subagent-handlers.ts';
import { createSettingsArchiveHandlers } from './settings-archive-handlers.ts';
import { createWorkspaceSettingsHandlers } from './workspace-settings-handlers.ts';
import { ToolApprovalBroker } from '../turns/tool-approval-broker.ts';
import { revertConversationToTurn } from '../turns/turn-revert-service.ts';
import { reconcileWorkspaceDiskProvenance } from '../turns/shell-provenance.helper.ts';
import { backfillProvenanceSpanCosts } from '../registry/pricing-recompute.helper.ts';
import { readContainedWorkspaceFile } from '../workspace/workspace-read-file.helper.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

export interface WorkbenchIpcHandlerDeps {
  getRuntime: () => WorkspaceRuntime; rebindWorkspace: (nextDir: string) => Promise<void>; globalRegistry: GlobalRegistryService; fsDialog: FsDialogService; approvalBroker?: ToolApprovalBroker;
  turnRunner: { startTurn(input: StartTurnInput): Promise<StartTurnResult>; abortAndAwaitScope(scopeKey: string): Promise<boolean>; getActiveRunId?(scopeKey: string): string | undefined; sendSubAgentMessage(subagentId: string, prompt: string): Promise<WorkbenchIpcChannelMap['subagent:sendMessage']['res']> };
}

type TypedWorkbenchHandlers = {
  [K in keyof WorkbenchIpcChannelMap]: (req: WorkbenchIpcChannelMap[K]['req']) => Promise<WorkbenchIpcChannelMap[K]['res']>;
};

/**
 * Constructs all extended workbench IPC handlers bound dynamically to the active
 * {@link WorkspaceRuntime}, global Launchpad registry, OS folder dialog, and turn runner.
 */
export function createWorkbenchIpcHandlers(
  deps: WorkbenchIpcHandlerDeps,
): NonNullable<DesktopIpcDependencies['workbench']> {
  const { getRuntime, rebindWorkspace, globalRegistry, fsDialog, turnRunner } = deps;
  const approvalBroker = deps.approvalBroker ?? new ToolApprovalBroker();

  const activateRebound = async (nextDir: string) => {
    await rebindWorkspace(nextDir);
    const ctx = await getRuntime().workspaceService.getContext();
    globalRegistry.syncWorkspaceOpened(ctx.workspaceDir, ctx.workspaceName, ctx.vcsKind);
    return ctx;
  };

  const handlers: TypedWorkbenchHandlers = {
    ...createSettingsArchiveHandlers({ getRuntime, globalRegistry }),
    ...createRulesSubagentHandlers({ getRuntime, turnRunner }),
    ...createWorkspaceSettingsHandlers({ getRuntime, approvalBroker }),
    ...createCustomizationsIpcHandlers({ getRuntime, globalRegistry }),
    ...createImportIpcHandlers({ getRuntime }),
    'workspace:getContext': async () => {
      const ctx = await getRuntime().workspaceService.getContext();
      if (!ctx.workspaceDir) ctx.recentWorkspaces = globalRegistry.listWorkspaces(false).active.map((w) => w.workspaceDir);
      return ctx;
    },
    'workspace:readFile': async (req) => {
      const rootDir = req?.conversationId ? (globalRegistry.impromptu.get(req.conversationId)?.workingDir ?? '') : getRuntime().workspaceDir;
      return readContainedWorkspaceFile(rootDir, req?.filePath ?? '');
    },
    'workspace:switchProject': async (req) => activateRebound((await getRuntime().workspaceService.switchWorkspace(req.workspaceDir)).workspaceDir),
    'project:openOrCreate': async (req) => activateRebound((await openOrCreateProjectWorkspace(getRuntime().workspaceService, req, undefined, getRuntime().scanner.getAgMemoryDataDir?.())).workspaceDir),
    'settings:update': async (req) => getRuntime().workspaceService.updateSettings(req),
    'conversation:createNode': async (req) => {
      const rt = getRuntime();
      return rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, req, rt.turnsRepo);
    },
    'conversation:updateNode': async (req) => getRuntime().projectGraph.updateConversationNode(getRuntime().db, req),
    'conversation:linkNodes': async (req) => {
      const rt = getRuntime();
      return rt.projectGraph.linkConversationNodes(rt.dagRepo, rt.projectId, req, rt.turnsRepo, rt.db);
    },
    'conversation:unlinkNodes': async (req) => getRuntime().projectGraph.unlinkConversationNodes(getRuntime().db, req),
    'conversation:upsertGroup': async (req) => getRuntime().projectGraph.upsertGroup(req),
    'conversation:deleteGroup': async (req) => getRuntime().projectGraph.deleteGroup(req.groupId),
    'conversation:purgeTempNodes': async (req) => getRuntime().projectGraph.purgeTemporaryNodes(getRuntime().db, req?.nodeId),
    'conversation:saveLayout': async (req) => getRuntime().projectGraph.saveLayout(req),
    'orchestrator:dispatchTurn': async (req) => {
      const rt = getRuntime();
      const autoToken = req.prompt?.trim().match(/^\/auto:([^\s]+)/i)?.[1];
      if (autoToken) {
        const r = await rt.automations.invokeAutomation({ automationId: autoToken, parentNodeId: req.nodeId });
        return {
          status: 'SUCCESS', turnId: r.runId, assistantMessage: r.reportSummary,
          costUsd: r.automation.kind === 'SUB_AGENT' ? 0.0018 : 0,
          totalTokens: r.automation.kind === 'SUB_AGENT' ? 420 : 0, transcript: r.transcript,
        };
      }
      return rt.turnService.dispatchTurn(req);
    },
    'orchestrator:startTurn': async (req) => turnRunner.startTurn(req),
    'orchestrator:revertTurn': async (req) => {
      const rt = getRuntime();
      return revertConversationToTurn(
        { db: rt.hasWorkspace ? rt.db : undefined, workspaceDir: rt.workspaceDir || undefined, dagRepo: rt.hasWorkspace ? rt.dagRepo : undefined, impromptuStore: globalRegistry.impromptu, turnRunner },
        req,
      );
    },
    'orchestrator:getNodeTranscript': async (req) => ({ ...getRuntime().turnService.getNodeTranscript(req.nodeId), activeRunId: turnRunner.getActiveRunId?.(`project:${req.nodeId}`) }),
    'sandbox:execCommand': async (req) => getRuntime().turnService.execSandboxCommand(req),
    'sandbox:rollbackCheckpoint': async (req) => getRuntime().turnService.rollbackCheckpoint(req),
    'provenance:reconcileWorkspace': async () => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) return { renamed: 0, deleted: 0, reconciled: 0 };
      const res = reconcileWorkspaceDiskProvenance({
        provRepo: rt.provRepo,
        workspaceDir: rt.workspaceDir,
        projectId: rt.projectId,
        foldersConfig: rt.workspaceSettingsStore.getSettings().folders,
      });
      backfillProvenanceSpanCosts(rt.db.raw);
      return res;
    },
    'dialog:pickFolder': async (req) => fsDialog.pickFolder(req),
    'workspace:listDir': async (req) => fsDialog.listDirectory(req),
    'workspace:createDir': async (req) => fsDialog.createDirectory(req),
    'workspace:setArchived': async (req) => globalRegistry.setWorkspaceArchived(req.workspaceDir, req.archived),
    'workspace:listRegistry': async (req) => globalRegistry.listWorkspaces(req?.includeArchived ?? true),
    'impromptu:list': async (req) => globalRegistry.impromptu.list(req?.includeArchived ?? true),
    'impromptu:create': async (req) => ({ conversation: globalRegistry.impromptu.create(req) }),
    'impromptu:update': async (req) => ({ conversation: globalRegistry.impromptu.update(req) }),
    'impromptu:setArchived': async (req) => globalRegistry.impromptu.setArchived(req.conversationId, req.archived),
    'impromptu:getTranscript': async (req) => ({ ...globalRegistry.impromptu.getTranscript(req.conversationId), activeRunId: turnRunner.getActiveRunId?.(`impromptu:${req.conversationId}`) }),
    'impromptu:promoteToProject': async (req) => promoteImpromptuToProject({
      store: globalRegistry.impromptu, agMemoryDataDir: getRuntime().scanner.getAgMemoryDataDir?.(),
      rebindWorkspace: async (dir) => {
        const ws = await activateRebound(dir);
        const rt = getRuntime();
        return {
          workspace: ws as unknown as Record<string, unknown>, projectId: rt.projectId, turnsRepo: rt.turnsRepo,
          createRootNode: (title, prov, modelId) => {
            const r = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title, phase: 'DESIGN', provider: prov, modelId, nodeType: 'ROOT', role: 'planner' });
            return { nodeId: r.node.id };
          },
        };
      },
    }, req),
  };

  return handlers as unknown as NonNullable<DesktopIpcDependencies['workbench']>;
}
