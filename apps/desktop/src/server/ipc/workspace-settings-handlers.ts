/**
 * @fileoverview IPC handler factory for per-workspace settings (`workspace:*Settings`)
 * and inline tool approval resolution (`orchestrator:resolveToolApproval`).
 */
import type { WorkspaceSettingsIpcChannelMap } from '../../ipc/workspace-settings-contracts.ts';
import type { ToolApprovalBroker } from '../turns/guards/tool-approval-broker.ts';
import { listWorkspaceSubdirs } from '../workspace/workspace-scope.helper.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

/** Dependencies injected into {@link createWorkspaceSettingsHandlers}. */
export interface WorkspaceSettingsHandlerDeps {
  getRuntime: (workspaceId?: string) => WorkspaceRuntime;
  approvalBroker: ToolApprovalBroker;
}

type TypedHandlers = {
  [K in keyof WorkspaceSettingsIpcChannelMap]: (req: WorkspaceSettingsIpcChannelMap[K]['req']) => Promise<WorkspaceSettingsIpcChannelMap[K]['res']>;
};

/** Builds typed IPC handlers for workspace settings CRUD and inline tool approvals. */
export function createWorkspaceSettingsHandlers(deps: WorkspaceSettingsHandlerDeps): TypedHandlers {
  const { getRuntime, approvalBroker } = deps;
  const snapshot = () => {
    const rt = getRuntime();
    if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
    return {
      workspaceDir: rt.workspaceDir,
      settingsPath: rt.workspaceSettingsStore.getSettingsPath(),
      settings: rt.workspaceSettingsStore.getSettings(),
      availableSubdirs: listWorkspaceSubdirs(rt.workspaceDir, 2),
    };
  };

  return {
    'workspace:getSettings': async () => snapshot(),
    'workspace:updateSettings': async (req) => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      rt.workspaceSettingsStore.updateSettings(req ?? {});
      return snapshot();
    },
    'workspace:resetSettings': async () => {
      const rt = getRuntime();
      if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
      rt.workspaceSettingsStore.resetSettings();
      return snapshot();
    },
    'orchestrator:resolveToolApproval': async (req) => {
      const approved = req.action === 'deny' ? false : Boolean(req.approved);
      const info = approvalBroker.resolveApproval(req.approvalId, {
        approved,
        ...(req.action ? { action: req.action } : {}),
        alwaysAllow: Boolean(req.alwaysAllow),
        workingDir: req.workingDir,
        reason: req.reason,
        ...(req.answer !== undefined ? { answer: req.answer } : {}),
        ...(Array.isArray(req.selectedOptions) ? { selectedOptions: req.selectedOptions } : {}),
      });
      const canPersist = !req.action || req.action === 'approve';
      if (info && info.mode !== 'quick_chat' && info.mode !== 'impromptu' && info.conflictKind !== 'file_lease' && info.conflictKind !== 'ask_user' && canPersist && approved && req.alwaysAllow) { // DEV_COMPAT(MX-141)
        const rt = getRuntime(info.workspaceId);
        if (rt.hasWorkspace) {
          if (info.permissionScope === 'workspace') {
            rt.workspaceSettingsStore.updateSettings({ permissions: { fileRead: 'allow', fileWrite: 'allow' } });
          } else if (info.permissionScope === 'external_folder') {
            const folder = (req.workingDir || info.folderPath || info.workingDir || '').trim();
            if (folder) {
              try {
                const cur = rt.workspaceSettingsStore.getSettings().folders.externalFolders;
                rt.workspaceSettingsStore.updateSettings({ folders: { externalFolders: [...cur, folder] } });
              } catch { /* folder may not exist yet prior to write_file */ }
            }
          } else {
            rt.workspaceSettingsStore.updateSettings({ permissions: { [info.capability]: 'allow' } });
          }
        }
      }
      return {
        resolved: info !== null,
        approvalId: req.approvalId,
        approved,
        ...(req.alwaysAllow ? { alwaysAllow: true } : {}),
        ...(req.workingDir ? { workingDir: req.workingDir } : {}),
      };
    },
  };
}
