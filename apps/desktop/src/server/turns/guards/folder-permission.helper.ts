/**
 * @fileoverview Blanket folder-level Read+Write and shell permission authorizer
 * for project-mode agent turns, eliminating per-file approval prompts.
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { NormalizedToolCall } from '../../../../../../packages/shared-types/src/index.ts';
import { classifyShellCommand } from '../../../../../../packages/sandbox/src/index.ts';
import { isProtectedPathOrCommand, isProtectedWorkspacePath } from '../../../../../../packages/security-vault/src/index.ts';
import { DEFAULT_APPROVED_SHELL_PREFIXES } from '../../registry/matrix-settings.helper.ts';
import type { WorkspaceFolderConfig, WorkspacePermissions } from '../../workspace/workspace-settings-store.ts';
import type { PermissionScope, ToolApprovalBroker, ToolCapability } from './tool-approval-broker.ts';
import { getMcpApprovalKey, type McpToolAuthMeta } from './mcp-approval-policy.helper.ts';

/** Optional blanket folder/shell permission flags stored in workspace settings. */
export interface ProjectAgentPermissions {
  allowRootReadWrite?: boolean;
  allowShellExec?: boolean;
  approvedExternalFolders?: string[];
}

/** Workspace settings subset consumed by {@link createProjectFolderAuthorizer}. */
export interface ProjectFolderAuthorizerSettings {
  permissions?: Partial<WorkspacePermissions>;
  folders?: Partial<WorkspaceFolderConfig>;
  agentPermissions?: ProjectAgentPermissions;
}

/** Authorization outcome returned by the project folder authorizer. */
export interface ProjectFolderAuthResult {
  allowed: boolean;
  approvedElevation?: boolean;
  extraExternalFolder?: string;
  reason?: string;
}

/** Input parameters for {@link createProjectFolderAuthorizer}. */
export interface CreateProjectFolderAuthorizerParams {
  runId: string;
  nodeId: string;
  workspaceId?: string;
  workspaceRoot: string;
  scratchDir?: string;
  workspaceSettings?: ProjectFolderAuthorizerSettings | null;
  getWorkspaceSettings?: () => ProjectFolderAuthorizerSettings | null;
  approvalBroker: ToolApprovalBroker;
  signal: AbortSignal;
  emitStatus: (payload: Record<string, unknown>) => void;
  onPersistRootReadWrite?: () => void;
  onPersistExternalFolder?: (folderPath: string) => void;
  approvedMcpTools?: Set<string>;
  onPersistShellExec?: () => void;
}

const isInsideDir = (target: string, root: string): boolean => {
  const rel = relative(resolve(root), resolve(target));
  return !rel.startsWith('..') && !isAbsolute(rel);
};

const findContainingApprovedDir = (target: string, folders: Iterable<string>): string | undefined => {
  for (const folder of folders) {
    if (folder && isInsideDir(target, folder)) return resolve(folder);
  }
  return undefined;
};

const resolveCallTargetPath = (call: NormalizedToolCall, workspaceRoot: string): string => {
  const a = (call.arguments ?? {}) as Record<string, unknown>;
  const raw = String(a.filePath ?? a.path ?? a.dirPath ?? a.targetDir ?? '').trim();
  if (!raw) return resolve(workspaceRoot);
  return isAbsolute(raw) ? resolve(raw) : resolve(workspaceRoot, raw);
};

const resolveContainingFolder = (targetPath: string, toolName: string): string => {
  const abs = resolve(targetPath);
  if (toolName === 'list_files' || toolName === 'search_files') return abs;
  try {
    if (existsSync(abs) && statSync(abs).isDirectory()) return abs;
  } catch { /* treat non-existent path as file target */ }
  return dirname(abs);
};

const summarizeTarget = (call: NormalizedToolCall, meta?: McpToolAuthMeta): string => {
  if (meta?.targetPreview) return meta.targetPreview.slice(0, 220);
  const a = (call.arguments ?? {}) as Record<string, unknown>;
  if (call.name === 'call_mcp_tool' && a.serverId && a.toolName) return `${String(a.serverId)}::${String(a.toolName)}`.slice(0, 220);
  return String(a.command ?? a.filePath ?? a.path ?? a.task ?? a.query ?? call.name).slice(0, 220);
};

/** Creates a blanket folder-level `authorizeTool` callback for project workspace turns. */
export function createProjectFolderAuthorizer(params: CreateProjectFolderAuthorizerParams) {
  const { runId, nodeId, workspaceId, workspaceSettings, approvalBroker, signal, emitStatus } = params;
  const rootAbs = resolve(params.workspaceRoot);
  const sessionExternalFolders = new Set<string>(
    [...(workspaceSettings?.agentPermissions?.approvedExternalFolders ?? []), ...(workspaceSettings?.folders?.externalFolders ?? []), params.scratchDir]
      .filter((f): f is string => Boolean(f))
      .map((f) => resolve(f)),
  );
  const sessionCaps = new Set<ToolCapability>();
  const sessionMcpTools = params.approvedMcpTools ?? new Set<string>();
  let sessionRootAllowed = false;
  let sessionShellAllowed = false;

  const promptUser = async (opts: {
    capability: ToolCapability; toolName: string; targetPreview: string; folderPath?: string; permissionScope?: PermissionScope;
  }) => {
    const { approval, decision } = approvalBroker.requestApproval({
      ...(workspaceId ? { workspaceId } : {}),
      runId, nodeId, mode: 'project', capability: opts.capability, toolName: opts.toolName,
      targetPreview: opts.targetPreview, ...(opts.folderPath ? { folderPath: opts.folderPath, workingDir: opts.folderPath } : {}),
      ...(opts.permissionScope ? { permissionScope: opts.permissionScope } : {}), interactive: true, signal,
    });
    emitStatus({ state: 'TOOL_APPROVAL_REQUIRED', ...approval });
    const res = await decision;
    emitStatus({
      state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: res.approved,
      alwaysAllow: Boolean(res.alwaysAllow), ...(res.workingDir ? { workingDir: res.workingDir } : {}), reason: res.reason,
    });
    return res;
  };

  return async (capability: ToolCapability, call: NormalizedToolCall, meta?: McpToolAuthMeta): Promise<ProjectFolderAuthResult> => {
    const liveSettings = params.getWorkspaceSettings?.() ?? workspaceSettings;
    const perms = liveSettings?.permissions;
    const explicitMode = perms?.[capability];
    if (explicitMode === 'deny') {
      return { allowed: false, reason: `Permission denied: "${capability}" is set to Deny in Workspace Settings.` };
    }

    if (capability === 'terminalExec') {
      const cmd = String(((call.arguments ?? {}) as Record<string, unknown>).command ?? '');
      const cls = classifyShellCommand(cmd, DEFAULT_APPROVED_SHELL_PREFIXES);
      if (cls.decision === 'BLOCK') {
        return { allowed: false, reason: cls.reason };
      }
      const isDestructive = cls.decision === 'REQUIRE_ELEVATION' && Boolean(cls.matchedRule?.startsWith('destructive-'));
      const blanketShell = Boolean(liveSettings?.agentPermissions?.allowShellExec) || explicitMode === 'allow' || sessionShellAllowed;
      if (!isDestructive && blanketShell) return { allowed: true, approvedElevation: true };
      const res = await promptUser({ capability, toolName: call.name, targetPreview: summarizeTarget(call), folderPath: rootAbs, permissionScope: 'shell' });
      if (!res.approved) return { allowed: false, reason: res.reason || 'User denied shell execution.' };
      if (!isDestructive && res.alwaysAllow) {
        sessionShellAllowed = true;
        params.onPersistShellExec?.();
      }
      return { allowed: true, approvedElevation: true };
    }

    if (capability !== 'fileRead' && capability !== 'fileWrite') {
      const mcpKey = getMcpApprovalKey(meta);
      if (mcpKey && sessionMcpTools.has(mcpKey)) return { allowed: true };
      if (!meta?.mcpApprovalRequired && ((explicitMode ?? 'allow') === 'allow' || sessionCaps.has(capability))) return { allowed: true };
      const res = await promptUser({ capability, toolName: call.name, targetPreview: summarizeTarget(call, meta) });
      if (!res.approved) return { allowed: false, reason: res.reason || `User denied "${call.name}" (${capability}).` };
      if (res.alwaysAllow) {
        if (mcpKey) sessionMcpTools.add(mcpKey);
        else if (!meta?.mcpApprovalRequired) sessionCaps.add(capability);
      }
      return { allowed: true };
    }

    const targetPath = resolveCallTargetPath(call, rootAbs);
    if (targetPath.includes('\0') || isProtectedWorkspacePath(targetPath, rootAbs).blocked) {
      return { allowed: false, reason: `Access denied for protected path "${targetPath}".` };
    }

    if (isInsideDir(targetPath, rootAbs)) {
      if (capability === 'fileRead' && explicitMode === 'allow') return { allowed: true };
      const rootBlanket = Boolean(liveSettings?.agentPermissions?.allowRootReadWrite)
        || (perms?.fileRead === 'allow' && perms?.fileWrite === 'allow')
        || sessionRootAllowed;
      if (rootBlanket) return { allowed: true };
      const res = await promptUser({ capability, toolName: call.name, targetPreview: rootAbs, folderPath: rootAbs, permissionScope: 'workspace' });
      if (!res.approved) return { allowed: false, reason: res.reason || `User denied Read+Write access to "${rootAbs}".` };
      if (res.alwaysAllow) {
        sessionRootAllowed = true;
        params.onPersistRootReadWrite?.();
      }
      return { allowed: true };
    }

    const liveExt = [...(liveSettings?.agentPermissions?.approvedExternalFolders ?? []), ...(liveSettings?.folders?.externalFolders ?? [])].filter(Boolean).map((f) => resolve(f));
    const existingExt = findContainingApprovedDir(targetPath, [...sessionExternalFolders, ...liveExt]);
    if (existingExt) return { allowed: true, extraExternalFolder: existingExt };

    const targetFolder = resolveContainingFolder(targetPath, call.name);
    if (targetFolder.includes('\0') || isProtectedPathOrCommand(targetFolder).blocked) {
      return { allowed: false, reason: `Access denied for protected folder "${targetFolder}".` };
    }
    const res = await promptUser({ capability, toolName: call.name, targetPreview: targetFolder, folderPath: targetFolder, permissionScope: 'external_folder' });
    if (!res.approved) return { allowed: false, reason: res.reason || `User denied Read+Write access to external folder "${targetFolder}".` };
    const finalFolder = res.workingDir?.trim() ? resolve(res.workingDir.trim()) : targetFolder;
    if (finalFolder.includes('\0') || isProtectedPathOrCommand(finalFolder).blocked) {
      return { allowed: false, reason: `Access denied for protected folder "${finalFolder}".` };
    }
    sessionExternalFolders.add(finalFolder);
    if (res.alwaysAllow) params.onPersistExternalFolder?.(finalFolder);
    return { allowed: true, extraExternalFolder: finalFolder };
  };
}
