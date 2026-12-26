/**
 * @fileoverview IPC handler factory for external conversation discovery,
 * DLP-scrubbed graph import, and writable conversation node forking.
 */
import type { ImportedGraphMode } from '../../../../../packages/shared-types/src/index.ts';
import type { WorkbenchIpcChannelMap } from '../../ipc/workbench-contracts.ts';
import { importExternalConversation, listExternalConversations } from '../importers/conversation-import.service.ts';
import { resolveConfiguredDefaultModel } from '../registry/default-model.helper.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { createEmptyLedger, mergeLedgerUpdate } from '../turns/ledger/ledger-schema.ts';
import { loadChatLedger, saveChatLedger } from '../turns/ledger/ledger-store.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

/** Dependencies injected into {@link createImportIpcHandlers}. */
export interface ImportIpcHandlerDeps {
  getRuntime: () => WorkspaceRuntime;
  globalRegistry?: GlobalRegistryService;
}

type ImportChannels = 'conversation:listExternalSources' | 'conversation:importExternal' | 'conversation:forkNode';
type TypedImportHandlers = {
  [K in ImportChannels]: (req: WorkbenchIpcChannelMap[K]['req']) => Promise<WorkbenchIpcChannelMap[K]['res']>;
};

function getEffectiveSettings(rt: WorkspaceRuntime) {
  const maybeRt = rt as WorkspaceRuntime & { getEffectiveSettings?: () => ReturnType<WorkspaceRuntime['workspaceService']['getSettings']> };
  return typeof maybeRt.getEffectiveSettings === 'function'
    ? maybeRt.getEffectiveSettings()
    : rt.workspaceService.getSettings();
}

function resolveDefaultImportMode(rt: WorkspaceRuntime): ImportedGraphMode {
  return getEffectiveSettings(rt).importedGraphMode ?? 'forkable';
}

function clipText(raw: string, max: number): string {
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Builds typed IPC handlers for `conversation:listExternalSources`, `conversation:importExternal`, and `conversation:forkNode`. */
export function createImportIpcHandlers(deps: ImportIpcHandlerDeps): TypedImportHandlers {
  const { getRuntime, globalRegistry } = deps;
  return {
    'conversation:listExternalSources': async (req) => {
      const rt = getRuntime();
      const conversations = await listExternalConversations({
        source: req?.source ?? 'all',
        workspaceDir: rt.hasWorkspace ? rt.workspaceDir : undefined,
      });
      return { conversations };
    },
    'conversation:importExternal': async (req) => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      const mode: ImportedGraphMode = req.mode ?? resolveDefaultImportMode(rt);
      const settings = getEffectiveSettings(rt);
      const defaultModel = resolveConfiguredDefaultModel({ settings, keysRepo: rt.keysRepo });
      return importExternalConversation({
        source: req.source,
        externalId: req.externalId,
        filePath: req.filePath,
        mode,
        projectId: rt.projectId,
        workspaceDir: rt.workspaceDir,
        dagRepo: rt.dagRepo,
        turnsRepo: rt.turnsRepo,
        projectGraph: rt.projectGraph,
        db: rt.db,
        dlpFirewall: rt.dlpFirewall,
        keysRepo: rt.keysRepo,
        defaultModel,
      });
    },
    'conversation:forkNode': async (req) => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      const sourceNode = rt.dagRepo.getNode?.(req.sourceNodeId);
      const settings = getEffectiveSettings(rt);
      const explicitModel = Boolean(req.provider && req.modelId?.trim());
      const chosen = explicitModel
        ? { provider: req.provider!, modelId: req.modelId!.trim() }
        : resolveConfiguredDefaultModel({
          settings,
          keysRepo: rt.keysRepo,
          preferred: sourceNode ? { provider: sourceNode.activeProvider, modelId: sourceNode.activeModelId } : undefined,
        });
      const forked = rt.projectGraph.forkConversationNode(
        rt.dagRepo,
        rt.projectId,
        req.sourceNodeId,
        {
          title: req.title,
          provider: chosen.provider,
          modelId: chosen.modelId,
          turnsRepo: rt.turnsRepo,
        },
      );
      rt.tasksRepo.cloneIncompleteTasksForBranch({
        projectId: rt.projectId,
        sourceNodeId: req.sourceNodeId,
        targetNodeId: forked.node.id,
      });
      try {
        const wsId = globalRegistry?.resolveWorkspaceId(rt.workspaceDir) || rt.projectId || 'default';
        const parentScopeKey = `project:${wsId}:${req.sourceNodeId}`;
        const childScopeKey = `project:${wsId}:${forked.node.id}`;
        const parentLedger = loadChatLedger({ mode: 'project', workspaceDir: rt.workspaceDir, scopeKey: parentScopeKey });
        const parentTurns = rt.turnsRepo.listNodeTranscript(req.sourceNodeId);
        const lastParentUser = [...parentTurns].reverse().find((t) => t.role === 'user' && t.content.trim());
        const sourceTitle = sourceNode?.title || req.sourceNodeId;
        const currentTask = parentLedger.currentTask || (lastParentUser ? clipText(lastParentUser.content, 320) : `Continue from "${sourceTitle}"`);
        const inherited = [
          `Forked from parent node ${req.sourceNodeId} ("${sourceTitle}", source: ${sourceNode?.source ?? 'matrix'}, original model: ${sourceNode?.activeProvider ?? 'unknown'}/${sourceNode?.activeModelId ?? 'unknown'}). Call read_parent_context("${req.sourceNodeId}") if verbatim parent messages are needed.`,
          ...parentLedger.inherited.slice(-6),
        ];
        const seeded = mergeLedgerUpdate(createEmptyLedger(childScopeKey), {
          currentTask,
          inherited,
          pinnedAdd: parentLedger.pinned.slice(-12),
          failedApproachesAdd: parentLedger.failedApproaches.slice(-8),
        });
        saveChatLedger({ mode: 'project', workspaceDir: rt.workspaceDir, scopeKey: childScopeKey }, seeded);
      } catch { /* best-effort child ledger seed */ }
      return forked;
    },
  };
}
