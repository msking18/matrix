/**
 * @fileoverview IPC handler factory for external conversation discovery,
 * DLP-scrubbed graph import, and writable conversation node forking.
 */
import type { ImportedGraphMode } from '../../../../../packages/shared-types/src/index.ts';
import type { WorkbenchIpcChannelMap } from '../../ipc/workbench-contracts.ts';
import { importExternalConversation, listExternalConversations } from '../importers/conversation-import.service.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

/** Dependencies injected into {@link createImportIpcHandlers}. */
export interface ImportIpcHandlerDeps {
  getRuntime: () => WorkspaceRuntime;
}

type ImportChannels = 'conversation:listExternalSources' | 'conversation:importExternal' | 'conversation:forkNode';
type TypedImportHandlers = {
  [K in ImportChannels]: (req: WorkbenchIpcChannelMap[K]['req']) => Promise<WorkbenchIpcChannelMap[K]['res']>;
};

function resolveDefaultImportMode(rt: WorkspaceRuntime): ImportedGraphMode {
  const maybeRt = rt as WorkspaceRuntime & { getEffectiveSettings?: () => { importedGraphMode?: ImportedGraphMode } };
  const settings = typeof maybeRt.getEffectiveSettings === 'function'
    ? maybeRt.getEffectiveSettings()
    : rt.workspaceService.getSettings();
  return settings.importedGraphMode ?? 'forkable';
}

/** Builds typed IPC handlers for `conversation:listExternalSources`, `conversation:importExternal`, and `conversation:forkNode`. */
export function createImportIpcHandlers(deps: ImportIpcHandlerDeps): TypedImportHandlers {
  const { getRuntime } = deps;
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
      });
    },
    'conversation:forkNode': async (req) => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      const forked = rt.projectGraph.forkConversationNode(
        rt.dagRepo,
        rt.projectId,
        req.sourceNodeId,
        {
          title: req.title,
          provider: req.provider,
          modelId: req.modelId,
          turnsRepo: rt.turnsRepo,
        },
      );
      rt.tasksRepo.cloneIncompleteTasksForBranch({
        projectId: rt.projectId,
        sourceNodeId: req.sourceNodeId,
        targetNodeId: forked.node.id,
      });
      return forked;
    },
  };
}
