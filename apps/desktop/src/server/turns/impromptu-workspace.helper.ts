/**
 * @fileoverview Matrix-managed temp folder lifecycle, target path/command resolution,
 * sandboxed shell execution, and interactive tool authorizer for Impromptu chats.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { NormalizedToolCall } from '../../../../../packages/shared-types/src/index.ts';
import { classifyShellCommand } from '../../../../../packages/sandbox/src/index.ts';
import { createCleanProcessEnv, DlpSecretFirewall, isProtectedPathOrCommand } from '../../../../../packages/security-vault/src/index.ts';
import { DEFAULT_APPROVED_SHELL_PREFIXES } from '../registry/matrix-settings.helper.ts';
import type { ImpromptuStore } from '../registry/impromptu-store.ts';
import type { ToolApprovalBroker, ToolCapability } from './tool-approval-broker.ts';
import { getMcpApprovalKey, type McpToolAuthMeta } from './mcp-approval-policy.helper.ts';
import type { SandboxExecResult } from './turn-execution-service.ts';

const DEFAULT_SAFE_PREFIXES = DEFAULT_APPROVED_SHELL_PREFIXES;
const FALLBACK_DLP = new DlpSecretFirewall();

/** Resolves the Matrix-managed root directory for Impromptu temp chat folders. */
export function resolveImpromptuTempRoot(globalDbPath: string): string {
  const override = process.env.MATRIX_IMPROMPTU_TEMP_DIR?.trim();
  if (override) return resolve(override);
  if (!globalDbPath || globalDbPath === ':memory:' || globalDbPath.startsWith('file:')) {
    return join(tmpdir(), 'matrix-temp', 'impromptu');
  }
  return join(dirname(resolve(globalDbPath)), 'temp', 'impromptu');
}

/** Resolves the per-chat Matrix temp folder path inside `tempRoot` without creating it on disk. */
export function resolveImpromptuTempDir(tempRoot: string, conversationId: string): string {
  const root = resolve(tempRoot);
  const safeId = (conversationId || 'chat').replace(/[^A-Za-z0-9._-]/g, '_') || 'chat';
  const dir = resolve(root, safeId);
  const rel = relative(root, dir);
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Invalid impromptu temp folder for "${conversationId}".`);
  }
  return dir;
}

/** Deletes the Matrix-managed temp folder for `conversationId` if it exists; never touches custom folders. */
export function cleanupImpromptuTempDir(tempRoot: string, conversationId: string): boolean {
  const root = resolve(tempRoot);
  const dir = resolveImpromptuTempDir(root, conversationId);
  const rel = relative(root, dir);
  if (rel.startsWith('..') || isAbsolute(rel) || !existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Resolves proposed working folder and human-readable approval preview for an Impromptu tool call. */
export function resolveImpromptuCallTarget(call: NormalizedToolCall, fallbackDir: string): { proposedDir: string; preview: string } {
  const a = (call.arguments ?? {}) as Record<string, unknown>;
  const targetDirArg = typeof a.targetDir === 'string' ? a.targetDir.trim() : '';
  const rawPath = String(a.filePath ?? a.path ?? a.dirPath ?? '').trim();
  let proposedDir = resolve(fallbackDir);
  if (targetDirArg) {
    proposedDir = resolve(targetDirArg);
  } else if (rawPath && isAbsolute(rawPath)) {
    proposedDir = call.name === 'list_files' || call.name === 'search_files' ? resolve(rawPath) : dirname(resolve(rawPath));
  }
  if (proposedDir.includes('\0') || isProtectedPathOrCommand(proposedDir).blocked) {
    throw new Error(`Access denied for protected folder "${proposedDir}".`);
  }
  let preview = call.name;
  if (call.name === 'run_shell') preview = String(a.command ?? '').trim() || 'run_shell';
  else if (call.name === 'write_file' || call.name === 'edit_file') {
    const bytes = typeof a.content === 'string' ? Buffer.byteLength(a.content, 'utf8') : undefined;
    preview = `${rawPath || '(file)'}${bytes !== undefined ? ` (${bytes} B)` : ''}`;
  } else if (rawPath) preview = rawPath;
  else if (typeof a.query === 'string' && a.query.trim()) preview = `search: ${a.query.trim()}`;
  return { proposedDir, preview: preview.slice(0, 220) };
}

/** Executes a shell command in `cwd` using Clean-Room env, Tier-4 AST classifier, and DLP scrubbing. */
export function execImpromptuShellCommand(opts: {
  cwd: string; command: string; bypassSandbox?: boolean; dlpFirewall?: DlpSecretFirewall;
  approvedShellPrefixes?: readonly string[]; sandboxMode?: string;
}): SandboxExecResult {
  const command = (opts.command ?? '').trim();
  const prefixes = opts.approvedShellPrefixes?.length ? opts.approvedShellPrefixes : DEFAULT_SAFE_PREFIXES;
  const cls = classifyShellCommand(command, prefixes);
  const sandboxTier = opts.sandboxMode ?? (opts.bypassSandbox ? 'elevated-bypass' : 'TIER1_KERNEL');
  const base = { command, decision: cls.decision, reason: cls.reason, matchedRule: cls.matchedRule, sandboxTier };
  if (cls.decision === 'BLOCK') return { ...base, executed: false, output: `BLOCKED by Tier-4 AST Classifier: ${cls.reason}` };
  if (cls.decision === 'REQUIRE_ELEVATION' && !opts.bypassSandbox) {
    return { ...base, executed: false, output: `ELEVATION REQUIRED: ${cls.reason} — Explicit user approval required.` };
  }
  const cleanEnv = Object.fromEntries(Object.entries(createCleanProcessEnv(process.env)).filter(([k]) => !/^(force_color|clicolor_force)$/i.test(k)));
  cleanEnv.NO_COLOR = '1'; cleanEnv.FORCE_COLOR = '0';
  const res = spawnSync(command, { cwd: opts.cwd, shell: true, env: cleanEnv, timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
  const rawOut = [res.stdout, res.stderr, res.error?.message].filter((s): s is string => Boolean(s && s.trim())).join('\n').trim();
  const output = (opts.dlpFirewall ?? FALLBACK_DLP).scrub(rawOut || `(exited with code ${res.status ?? 0})`).sanitizedText;
  return { ...base, executed: true, exitCode: res.status ?? (res.error ? 1 : 0), output };
}

const isInsideDir = (target: string, root: string): boolean => {
  const rel = relative(resolve(root), resolve(target));
  return !rel.startsWith('..') && !isAbsolute(rel);
};

/** Creates an interactive permission authorizer for Impromptu mode backed by `ToolApprovalBroker` and `ImpromptuStore`. */
export function createImpromptuToolAuthorizer(params: {
  runId: string; conversationId: string; workspaceId?: string; impromptuStore: ImpromptuStore;
  approvalBroker: ToolApprovalBroker; signal: AbortSignal; emitStatus: (payload: Record<string, unknown>) => void;
  approvedMcpTools?: Set<string>;
}) {
  const { runId, conversationId, workspaceId, impromptuStore, approvalBroker, signal, emitStatus } = params;
  const sessionApprovedFolders = new Set<string>();
  const sessionCaps = new Set<ToolCapability>();
  const sessionMcpTools = params.approvedMcpTools ?? new Set<string>();

  return async (capability: ToolCapability, call: NormalizedToolCall, meta?: McpToolAuthMeta): Promise<{ allowed: boolean; approvedElevation?: boolean; workingDir?: string; reason?: string }> => {
    const conv = impromptuStore.get(conversationId);
    const defaultTempDir = impromptuStore.getDefaultTempDir(conversationId);
    const fallbackDir = conv?.workingDir || defaultTempDir;
    const { proposedDir, preview } = resolveImpromptuCallTarget(call, fallbackDir);
    const isFileCap = capability === 'fileRead' || capability === 'fileWrite';
    const mcpKey = getMcpApprovalKey(meta);

    if (mcpKey && sessionMcpTools.has(mcpKey)) {
      return { allowed: true, workingDir: conv?.workingDir };
    }

    if (isFileCap) {
      for (const dir of sessionApprovedFolders) {
        if (isInsideDir(proposedDir, dir)) return { allowed: true, workingDir: dir };
      }
      const hasFileCap = Boolean(conv?.approvedCapabilities?.includes('fileRead') || conv?.approvedCapabilities?.includes('fileWrite'));
      if (hasFileCap && conv?.workingDir && isInsideDir(proposedDir, conv.workingDir)) {
        return { allowed: true, workingDir: conv.workingDir };
      }
    } else if (!meta?.mcpApprovalRequired && conv?.workingDir && isInsideDir(proposedDir, conv.workingDir) && (conv.approvedCapabilities?.includes(capability) || sessionCaps.has(capability))) {
      return { allowed: true, approvedElevation: capability === 'terminalExec', workingDir: conv.workingDir };
    }

    const scopeFolder = conv?.workingDir && isInsideDir(proposedDir, conv.workingDir) ? resolve(conv.workingDir) : proposedDir;
    const permissionScope = capability === 'terminalExec' ? 'shell' : 'impromptu_folder';
    const { approval, decision } = approvalBroker.requestApproval({
      ...(workspaceId ? { workspaceId } : {}),
      runId, nodeId: `impromptu:${conversationId}`, mode: 'impromptu', conversationId,
      capability, toolName: call.name, targetPreview: meta?.targetPreview || preview,
      folderPath: scopeFolder, permissionScope, workingDir: scopeFolder,
      isDefaultTempDir: isInsideDir(scopeFolder, defaultTempDir), interactive: true, signal,
    });
    emitStatus({ state: 'TOOL_APPROVAL_REQUIRED', ...approval });
    const res = await decision;
    if (!res.approved) {
      emitStatus({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: false, alwaysAllow: false, reason: res.reason });
      return { allowed: false, reason: res.reason || `User denied "${call.name}" in Impromptu chat.` };
    }
    const finalDir = res.workingDir?.trim() ? resolve(res.workingDir.trim()) : scopeFolder;
    if (finalDir.includes('\0') || isProtectedPathOrCommand(finalDir).blocked) {
      emitStatus({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: false, alwaysAllow: false, reason: 'Protected folder denied.' });
      return { allowed: false, reason: `Access denied for protected folder "${finalDir}".` };
    }
    if (isFileCap) {
      sessionApprovedFolders.add(finalDir);
      impromptuStore.setWorkspacePolicy(conversationId, { workingDir: finalDir, ...(res.alwaysAllow ? { addCapability: 'fileRead' } : {}) });
      if (res.alwaysAllow) impromptuStore.setWorkspacePolicy(conversationId, { workingDir: finalDir, addCapability: 'fileWrite' });
    } else {
      if (res.alwaysAllow && mcpKey) {
        sessionMcpTools.add(mcpKey);
        impromptuStore.setWorkspacePolicy(conversationId, { workingDir: finalDir });
      } else if (res.alwaysAllow && !meta?.mcpApprovalRequired) {
        sessionCaps.add(capability);
        impromptuStore.setWorkspacePolicy(conversationId, { workingDir: finalDir, addCapability: capability });
      } else {
        impromptuStore.setWorkspacePolicy(conversationId, { workingDir: finalDir });
      }
    }
    emitStatus({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: true, alwaysAllow: Boolean(res.alwaysAllow), workingDir: finalDir });
    return { allowed: true, approvedElevation: capability === 'terminalExec', workingDir: finalDir };
  };
}
