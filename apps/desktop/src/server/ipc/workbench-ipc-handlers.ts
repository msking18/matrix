/**
 * @fileoverview Builds the full `DesktopIpcDependencies['workbench']` channel map
 * spanning workspace runtime rebinding, Launchpad, quick chats, SSE turns, and CRUD.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DesktopIpcDependencies } from '../../main/ipc-router.ts';
import { isQuickChatMode } from '../../ipc/harness-contracts.ts';
import type { StartTurnInput, StartTurnResult, WorkbenchIpcChannelMap } from '../../ipc/ipc-contracts.ts';
import type { FsDialogService } from '../workspace/fs-dialog-service.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { resolveConfiguredDefaultModel } from '../registry/default-model.helper.ts';
import { WorkspaceService } from '../workspace/workspace-service.ts';
import { promoteQuickChatToProject } from '../registry/quick-chat-promote.ts';
import { openOrCreateProjectWorkspace } from '../project/project-init-helper.ts';
import { createCustomizationsIpcHandlers } from './customizations-ipc-handlers.ts';
import { createImportIpcHandlers } from './import-ipc-handlers.ts';
import { createRulesSubagentHandlers } from './rules-subagent-handlers.ts';
import { createSettingsArchiveHandlers } from './settings-archive-handlers.ts';
import { createWorkspaceSettingsHandlers } from './workspace-settings-handlers.ts';
import { ToolApprovalBroker } from '../turns/guards/tool-approval-broker.ts';
import type { TaskMutationTracker } from '../turns/runtime/turn-tasks-sync.helper.ts';
import { revertConversationToTurn } from '../turns/turn-revert-service.ts';
import { rebuildLedgerFromTranscript } from '../turns/ledger/turn-ledger-bridge.helper.ts';
import { createQuickChatTurnStore, createProjectTurnStore } from '../turns/turn-store.ts';
import { reconcileWorkspaceDiskProvenance } from '../turns/runtime/shell-provenance.helper.ts';
import { backfillProvenanceSpanCosts } from '../registry/pricing-recompute.helper.ts';
import { readContainedWorkspaceFile } from '../workspace/workspace-read-file.helper.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';
import type { WorkspaceRuntimePool } from '../workspace/workspace-runtime-pool.ts';
import type { ChatWorktreeService } from '../workspace/chat-worktree-service.ts';
import { createPoolWorktreeHandlers } from './pool-worktree-handlers.ts';
import { createMcpVaultIpcHandlers } from './mcp-vault-ipc-handlers.ts';
import { createAgentTaskIpcHandlers } from './agent-tasks-ipc-handlers.ts';
import { createSwarmIpcHandlers } from './swarm-ipc-handlers.ts';
import { createApiIpcHandlers } from './api-ipc-handlers.ts';
import { createPluginsIpcHandlers } from './plugins-ipc-handlers.ts';
import { createAutomationsV2IpcHandlers } from './automations-v2-ipc-handlers.ts';
import { createNotificationsIpcHandlers } from './notifications-handlers.ts';
import { createReleaseDiagnosticsHandlers } from './release-diagnostics-handlers.ts';
import type { ReleaseNotifierService } from '../registry/release-notifier.service.ts';
import type { PluginManagerService } from '../plugins/plugin-manager-service.ts';
import type { PluginProcessHost } from '../plugins/plugin-process-host.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';

export interface WorkbenchIpcHandlerDeps {
  getRuntime: (workspaceId?: string) => WorkspaceRuntime; rebindWorkspace: (nextDir: string) => Promise<void>; globalRegistry: GlobalRegistryService; fsDialog: FsDialogService; approvalBroker?: ToolApprovalBroker; taskMutationTracker?: TaskMutationTracker; eventBus?: DaemonEventBus;
  pool?: WorkspaceRuntimePool; worktreeService?: ChatWorktreeService; syncOpenedWorkspace?: (rt: WorkspaceRuntime) => Promise<void>;
  pluginManager?: PluginManagerService; pluginHost?: PluginProcessHost; releaseNotifier?: ReleaseNotifierService;
  runInWorkspaceScope?: <T>(workspaceId: string | undefined, fn: () => Promise<T>) => Promise<T>;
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
    ...createSettingsArchiveHandlers({ getRuntime, getOpenRuntime: (wsDir) => deps.pool?.get(wsDir) ?? null, globalRegistry }),
    ...createRulesSubagentHandlers({ getRuntime, turnRunner }),
    ...createWorkspaceSettingsHandlers({ getRuntime, approvalBroker }),
    ...createCustomizationsIpcHandlers({ getRuntime, globalRegistry }),
    ...createImportIpcHandlers({ getRuntime, globalRegistry }),
    ...createMcpVaultIpcHandlers({ getRuntime, globalRegistry }),
    ...createAgentTaskIpcHandlers({ getRuntime, globalRegistry, taskMutationTracker: deps.taskMutationTracker, eventBus: deps.eventBus }),
    ...createSwarmIpcHandlers({ getRuntime, globalRegistry }),
    ...createApiIpcHandlers({ globalRegistry }),
    ...createAutomationsV2IpcHandlers({ getRuntime, globalRegistry }),
    ...createNotificationsIpcHandlers({ store: globalRegistry.notifications, eventBus: deps.eventBus }),
    ...createReleaseDiagnosticsHandlers({ globalRegistry, releaseNotifier: deps.releaseNotifier, eventBus: deps.eventBus }),
    ...(deps.pluginManager ? createPluginsIpcHandlers({ getRuntime, pluginManager: deps.pluginManager, pluginHost: deps.pluginHost, globalRegistry }) : ({} as Record<string, never>)),
    ...(deps.pool && deps.worktreeService
      ? createPoolWorktreeHandlers({ pool: deps.pool, approvalBroker, worktreeService: deps.worktreeService, resolveRuntime: getRuntime, syncOpenedWorkspace: deps.syncOpenedWorkspace })
      : ({} as Pick<TypedWorkbenchHandlers, 'workspace:openPooled' | 'workspace:listOpen' | 'workspace:getActivity' | 'approvals:listPending' | 'worktree:create' | 'worktree:diff' | 'worktree:merge' | 'worktree:remove'>)),
    'workspace:getContext': async () => {
      const ctx = await getRuntime().workspaceService.getContext();
      if (!ctx.workspaceDir) ctx.recentWorkspaces = globalRegistry.listWorkspaces(false).active.map((w) => w.workspaceDir);
      return ctx;
    },
    'workspace:readFile': async (req) => {
      const rt = getRuntime();
      const rootDir = req?.conversationId
        ? (globalRegistry.quickChats.get(req.conversationId)?.workingDir || globalRegistry.quickChats.getDefaultTempDir(req.conversationId))
        : rt.workspaceDir;
      const folders = req?.conversationId ? undefined : rt.workspaceSettingsStore.getSettings().folders;
      return readContainedWorkspaceFile(rootDir, req?.filePath ?? '', folders);
    },
    'workspace:switchProject': async (req) => {
      const targetDir = typeof req?.workspaceDir === 'string' && req.workspaceDir.trim() ? resolve(req.workspaceDir.trim()) : '';
      if (!targetDir) throw new Error('Workspace directory path must be non-empty');
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) throw new Error(`Workspace directory does not exist: ${targetDir}`);
      return activateRebound(targetDir);
    },
    'project:openOrCreate': async (req) => {
      let isNewEmptyDir = false;
      if (req.mode === 'NEW') {
        const targetDir = !req.usePathAsRoot && req.name?.trim() ? resolve(req.path, req.name.trim()) : resolve(req.path);
        isNewEmptyDir = !existsSync(targetDir) || readdirSync(targetDir).filter((n) => n !== '.git' && n !== '.matrix').length === 0;
      }
      const probe = new WorkspaceService(null, () => globalRegistry.settings.getGlobalSettings());
      const opened = await openOrCreateProjectWorkspace(probe, req, undefined, getRuntime().scanner.getAgMemoryDataDir?.());
      if (req.mode === 'NEW' && isNewEmptyDir) {
        globalRegistry.vault.secrets.setWorkspaceTrusted(opened.workspaceDir, true);
      }
      return activateRebound(opened.workspaceDir);
    },
    'settings:update': async (req) => getRuntime().workspaceService.updateSettings(req),
    'conversation:createNode': async (req) => {
      const rt = getRuntime();
      const created = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, req, rt.turnsRepo);
      if (req.parentNodeId) rt.tasksRepo.cloneIncompleteTasksForBranch({ projectId: rt.projectId, sourceNodeId: req.parentNodeId, targetNodeId: created.node.id });
      return created;
    },
    'conversation:updateNode': async (req) => {
      const rt = getRuntime((req as { workspaceId?: string }).workspaceId);
      return rt.projectGraph.updateConversationNode(rt.db, req);
    },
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
      const autoToken = req.prompt?.trim().match(/^\/(?:auto|macro):([^\s]+)/i)?.[1];
      if (autoToken) {
        const r = await rt.automations.invokeAutomation({ automationId: autoToken, parentNodeId: req.nodeId });
        return {
          status: r.status === 'COMPLETED' ? 'SUCCESS' : 'FAILED', turnId: r.runId, assistantMessage: r.reportSummary,
          costUsd: r.costUsd, totalTokens: r.totalTokens, transcript: r.transcript,
        };
      }
      return rt.turnService.dispatchTurn(req);
    },
    'orchestrator:startTurn': async (req) => turnRunner.startTurn(req),
    'orchestrator:updatePendingMessage': async (req) => ({ updated: turnRunner.updatePendingMessage(req) }),
    'orchestrator:deletePendingMessage': async (req) => ({ deleted: turnRunner.deletePendingMessage(req) }),
    'orchestrator:revertTurn': async (req) => {
      const rt = getRuntime();
      const res = await revertConversationToTurn(
        { db: rt.hasWorkspace ? rt.db : undefined, workspaceDir: rt.workspaceDir || undefined, dagRepo: rt.hasWorkspace ? rt.dagRepo : undefined, quickChatStore: globalRegistry.quickChats, turnRunner },
        req,
      );
      try {
        if (req.mode === 'project' && rt.hasWorkspace && req.nodeId) {
          const wsId = rt.workspaceId || rt.projectId || 'default';
          const transcript = createProjectTurnStore(rt.turnsRepo, { projectId: rt.projectId, nodeId: req.nodeId }).getTranscript();
          rebuildLedgerFromTranscript({ mode: 'project', workspaceDir: rt.workspaceDir, scopeKey: `project:${wsId}:${req.nodeId}`, transcript });
        } else if (isQuickChatMode(req.mode) && req.conversationId) {
          const transcript = createQuickChatTurnStore(globalRegistry.quickChats, req.conversationId).getTranscript();
          rebuildLedgerFromTranscript({ mode: 'quick_chat', globalDbPath: globalRegistry.dbPath, scopeKey: `quick_chat:${req.conversationId}`, transcript });
        }
      } catch { /* best-effort ledger rebuild */ }
      return res;
    },
    'orchestrator:getNodeTranscript': async (req) => {
      const wsId = (req as { workspaceId?: string }).workspaceId;
      const scopeKey = wsId ? `project:${wsId}:${req.nodeId}` : `project:${req.nodeId}`;
      return { ...getRuntime(wsId).turnService.getNodeTranscript(req.nodeId), activeRunId: turnRunner.getActiveRunId?.(scopeKey) };
    },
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
    'quickChat:list': async (req) => globalRegistry.quickChats.list(req?.includeArchived ?? true),
    'quickChat:create': async (req) => {
      const rt = getRuntime();
      const resolved = resolveConfiguredDefaultModel({
        settings: rt.workspaceService.getSettings(),
        keysRepo: rt.keysRepo,
        preferred: req?.provider && req?.modelId ? { provider: req.provider, modelId: req.modelId } : undefined,
      });
      const keepExplicitKey = req?.apiKeyId && resolved.provider === req?.provider;
      return {
        conversation: globalRegistry.quickChats.create({
          ...req,
          provider: resolved.provider,
          modelId: resolved.modelId,
          apiKeyId: keepExplicitKey ? req.apiKeyId : (resolved.apiKeyId ?? null),
        }),
      };
    },
    'quickChat:update': async (req) => ({ conversation: globalRegistry.quickChats.update(req) }),
    'quickChat:setArchived': async (req) => globalRegistry.quickChats.setArchived(req.conversationId, req.archived),
    'quickChat:getTranscript': async (req) => ({ ...globalRegistry.quickChats.getTranscript(req.conversationId), activeRunId: turnRunner.getActiveRunId?.(`quick_chat:${req.conversationId}`) }),
    'quickChat:promoteToProject': async (req) => {
      const gs = globalRegistry.settings.getGlobalSettings();
      return promoteQuickChatToProject({
        store: globalRegistry.quickChats,
        agMemoryDataDir: getRuntime().scanner.getAgMemoryDataDir?.(),
        skipMemoryInit: (gs.memoryBackend ?? 'builtin') !== 'builtin' || !(gs.agMemoryAutoHydrate ?? true),
        rebindWorkspace: async (dir) => {
          const ws = await activateRebound(dir);
          const rt = getRuntime();
          return {
            workspace: ws as unknown as Record<string, unknown>, projectId: rt.projectId, turnsRepo: rt.turnsRepo, tasksRepo: rt.tasksRepo,
            createRootNode: (title, prov, modelId) => {
              const r = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title, phase: 'DESIGN', provider: prov, modelId, nodeType: 'ROOT', role: 'planner' });
              return { nodeId: r.node.id };
            },
          };
        },
      }, req);
    },
  };

  if (deps.runInWorkspaceScope) {
    const scopeRun = deps.runInWorkspaceScope;
    for (const key of Object.keys(handlers) as Array<keyof TypedWorkbenchHandlers>) {
      const orig = handlers[key] as (req: unknown) => Promise<unknown>;
      (handlers as Record<string, (req: unknown) => Promise<unknown>>)[key] = (req) => {
        const wsId = req && typeof req === 'object' ? (req as { workspaceId?: unknown }).workspaceId : undefined;
        return scopeRun(typeof wsId === 'string' ? wsId : undefined, () => orig(req));
      };
    }
  }
  return handlers as unknown as NonNullable<DesktopIpcDependencies['workbench']>;
}
