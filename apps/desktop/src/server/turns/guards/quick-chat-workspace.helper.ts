/**
 * @fileoverview Matrix-managed temp folder lifecycle, target path/command resolution,
 * sandboxed shell execution, and interactive tool authorizer for Quick Chat conversations.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { NormalizedToolCall } from '../../../../../../packages/shared-types/src/index.ts';
import { classifyShellCommand, resolveSandboxSpawnSpec, type SandboxCapabilities } from '../../../../../../packages/sandbox/src/index.ts';
import { createCleanProcessEnv, DlpSecretFirewall, isProtectedPathOrCommand } from '../../../../../../packages/security-vault/src/index.ts';
import { DEFAULT_APPROVED_SHELL_PREFIXES } from '../../registry/matrix-settings.helper.ts';
import type { QuickChatStore } from '../../registry/quick-chat-store.ts';
import type { ToolApprovalBroker, ToolCapability } from './tool-approval-broker.ts';
import { getMcpApprovalKey, type McpToolAuthMeta } from './mcp-approval-policy.helper.ts';
import type { SandboxExecResult } from '../turn-execution-service.ts';

const DEFAULT_SAFE_PREFIXES = DEFAULT_APPROVED_SHELL_PREFIXES;
const FALLBACK_DLP = new DlpSecretFirewall();

/** Resolves the Matrix-managed root directory for Quick Chat temp folders. */
export function resolveQuickChatTempRoot(globalDbPath: string): string {
  // DEV_COMPAT(MX-141): drop MATRIX_IMPROMPTU_TEMP_DIR fallback before v1.0.0 release
  const override = process.env.MATRIX_QUICK_CHAT_TEMP_DIR?.trim() || process.env.MATRIX_IMPROMPTU_TEMP_DIR?.trim();
  if (override) return resolve(override);
  if (!globalDbPath || globalDbPath === ':memory:' || globalDbPath.startsWith('file:')) {
    return join(tmpdir(), 'matrix-temp', 'quick-chat');
  }
  return join(dirname(resolve(globalDbPath)), 'temp', 'quick-chat');
}

/** Resolves the per-chat Matrix temp folder path inside `tempRoot` without creating it on disk. */
export function resolveQuickChatTempDir(tempRoot: string, conversationId: string): string {
  const root = resolve(tempRoot);
  const safeId = (conversationId || 'chat').replace(/[^A-Za-z0-9._-]/g, '_') || 'chat';
  const dir = resolve(root, safeId);
  const rel = relative(root, dir);
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Invalid quick chat temp folder for "${conversationId}".`);
  }
  return dir;
}

/** Deletes the Matrix-managed temp folder for `conversationId` if it exists; never touches custom folders. */
export function cleanupQuickChatTempDir(tempRoot: string, conversationId: string): boolean {
  const root = resolve(tempRoot);
  const dir = resolveQuickChatTempDir(root, conversationId);
  const rel = relative(root, dir);
  if (rel.startsWith('..') || isAbsolute(rel) || !existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Resolves proposed working folder and human-readable approval preview for a Quick Chat tool call. */
export function resolveQuickChatCallTarget(call: NormalizedToolCall, fallbackDir: string): { proposedDir: string; preview: string } {
  const a = (call.arguments ?? {}) as Record<string, unknown>;
  const targetDirArg = typeof a.targetDir === 'string' ? a.targetDir.trim() : '';
  const rawPath = String(a.filePath ?? a.path ?? a.dirPath ?? '').trim();
  let proposedDir = resolve(fallbackDir);
  if (targetDirArg) {
    proposedDir = isAbsolute(targetDirArg) ? resolve(targetDirArg) : resolve(fallbackDir, targetDirArg);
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

type QuickChatShellOpts = {
  cwd: string; command: string; bypassSandbox?: boolean; dlpFirewall?: DlpSecretFirewall;
  approvedShellPrefixes?: readonly string[]; sandboxMode?: 'TIER1_KERNEL' | 'TIER2_CONTAINER';
  containerImage?: string; capabilities?: SandboxCapabilities;
  timeoutMs?: number; signal?: AbortSignal;
};

function prepareQuickChatShellSpec(opts: QuickChatShellOpts) {
  const command = (opts.command ?? '').trim();
  const prefixes = opts.approvedShellPrefixes?.length ? opts.approvedShellPrefixes : DEFAULT_SAFE_PREFIXES;
  const cls = classifyShellCommand(command, prefixes);
  const requestedMode = opts.sandboxMode ?? 'TIER1_KERNEL';
  const requireTier2 = requestedMode === 'TIER2_CONTAINER';
  const spec = resolveSandboxSpawnSpec({
    command, cwd: opts.cwd, requestedMode, allowNetwork: Boolean(opts.bypassSandbox),
    failClosed: requireTier2, allowDegradedHost: !requireTier2, containerImage: opts.containerImage,
    ...(opts.capabilities ? { capabilities: opts.capabilities } : { sessionKey: opts.cwd }),
  });
  const base = { command, decision: cls.decision, reason: cls.reason, matchedRule: cls.matchedRule, sandboxTier: spec.actualTier };
  if (cls.decision === 'BLOCK') return { earlyResult: { ...base, executed: false, output: `BLOCKED by Tier-4 AST Classifier: ${cls.reason}` } as SandboxExecResult };
  if (cls.decision === 'REQUIRE_ELEVATION' && !opts.bypassSandbox) {
    return { earlyResult: { ...base, executed: false, output: `ELEVATION REQUIRED: ${cls.reason} — Explicit user approval required.` } as SandboxExecResult };
  }
  if (spec.blocked || spec.actualTier === 'FAIL_CLOSED') {
    const reason = spec.fallbackReason ?? 'Tier 2 container runtime (Docker/Podman) is not running.';
    return { earlyResult: { ...base, decision: 'BLOCK', reason, sandboxTier: 'FAIL_CLOSED', executed: false, output: `BLOCKED (FAIL_CLOSED): ${reason}` } as SandboxExecResult };
  }
  const cleanEnv = Object.fromEntries(Object.entries(createCleanProcessEnv(process.env)).filter(([k]) => !/^(force_color|clicolor_force)$/i.test(k)));
  cleanEnv.NO_COLOR = '1'; cleanEnv.FORCE_COLOR = '0';
  return { base, spec, cleanEnv };
}

/** Executes a shell command synchronously in `cwd` (kept for sync unit tests / callers). */
export function execQuickChatShellCommand(opts: QuickChatShellOpts): SandboxExecResult {
  const prep = prepareQuickChatShellSpec(opts);
  if ('earlyResult' in prep) return prep.earlyResult;
  const { base, spec, cleanEnv } = prep;
  const res = spawnSync(spec.file, spec.args, { cwd: opts.cwd, shell: spec.shell, windowsHide: true, env: cleanEnv, timeout: opts.timeoutMs ?? 15000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
  const rawOut = [res.stdout, res.stderr, res.error?.message].filter((s): s is string => Boolean(s && s.trim())).join('\n').trim();
  const output = (opts.dlpFirewall ?? FALLBACK_DLP).scrub(rawOut || `(exited with code ${res.status ?? 0})`).sanitizedText;
  return { ...base, executed: true, exitCode: res.status ?? (res.error ? 1 : 0), output };
}

/** Executes a shell command asynchronously without blocking the event loop; supports `AbortSignal` & timeout cancellation. */
export function execQuickChatShellCommandAsync(opts: QuickChatShellOpts): Promise<SandboxExecResult> {
  const prep = prepareQuickChatShellSpec(opts);
  if ('earlyResult' in prep) return Promise.resolve(prep.earlyResult);
  const { base, spec, cleanEnv } = prep;
  const timeoutMs = Math.max(100, Math.min(120_000, Math.floor(opts.timeoutMs ?? 15_000)));
  const MAX_BUF = 1024 * 1024;
  return new Promise<SandboxExecResult>((resolvePromise) => {
    let stdout = '', stderr = '', settled = false, stopReason = '';
    const child = spawn(spec.file, spec.args, { cwd: opts.cwd, shell: spec.shell, windowsHide: true, env: cleanEnv });
    const killTree = () => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 2000 }); } catch { /* ignore */ }
      } else {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref?.();
    };
    const finish = (code: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      const rawOut = [stdout, stderr, stopReason, errMsg].filter((s): s is string => Boolean(s && s.trim())).join('\n').trim();
      const output = (opts.dlpFirewall ?? FALLBACK_DLP).scrub(rawOut || `(exited with code ${code ?? 0})`).sanitizedText;
      resolvePromise({ ...base, executed: true, exitCode: stopReason ? 1 : (code ?? (errMsg ? 1 : 0)), output });
    };
    const onAbort = () => { stopReason = 'Command aborted.'; killTree(); finish(1); };
    const timer = setTimeout(() => { stopReason = `Command timed out after ${timeoutMs}ms.`; killTree(); finish(1); }, timeoutMs);
    timer.unref?.();
    if (opts.signal) {
      if (opts.signal.aborted) { onAbort(); return; }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', (d: Buffer) => { if (stdout.length < MAX_BUF) stdout += d.toString('utf8').slice(0, MAX_BUF - stdout.length); });
    child.stderr?.on('data', (d: Buffer) => { if (stderr.length < MAX_BUF) stderr += d.toString('utf8').slice(0, MAX_BUF - stderr.length); });
    child.on('error', (err) => finish(1, err.message));
    child.on('close', (code) => finish(code));
  });
}

const isInsideDir = (target: string, root: string): boolean => {
  const rel = relative(resolve(root), resolve(target));
  return !rel.startsWith('..') && !isAbsolute(rel);
};

/** Creates an interactive permission authorizer for Quick Chat mode backed by `ToolApprovalBroker` and `QuickChatStore`. */
export function createQuickChatToolAuthorizer(params: {
  runId: string; conversationId: string; workspaceId?: string; quickChatStore: QuickChatStore;
  approvalBroker: ToolApprovalBroker; signal: AbortSignal; emitStatus: (payload: Record<string, unknown>) => void;
  approvedMcpTools?: Set<string>;
}) {
  const { runId, conversationId, workspaceId, quickChatStore, approvalBroker, signal, emitStatus } = params;
  const sessionApprovedFolders = new Set<string>();
  const sessionCaps = new Set<ToolCapability>();
  const sessionMcpTools = params.approvedMcpTools ?? new Set<string>();
  const inflightApprovals = new Map<string, Promise<{ allowed: boolean; approvedElevation?: boolean; workingDir?: string; reason?: string }>>();

  return async (capability: ToolCapability, call: NormalizedToolCall, meta?: McpToolAuthMeta): Promise<{ allowed: boolean; approvedElevation?: boolean; workingDir?: string; reason?: string }> => {
    const conv = quickChatStore.get(conversationId);
    const defaultTempDir = quickChatStore.getDefaultTempDir(conversationId);
    const fallbackDir = conv?.workingDir || defaultTempDir;
    const { proposedDir, preview } = resolveQuickChatCallTarget(call, fallbackDir);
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
    const coalesceKey = mcpKey ? `mcp:${mcpKey}` : `${isFileCap ? 'file' : capability}:${scopeFolder}`;
    const existing = inflightApprovals.get(coalesceKey);
    if (existing) {
      const prev = await existing;
      if (prev.allowed) return { allowed: true, approvedElevation: capability === 'terminalExec', workingDir: prev.workingDir };
      return prev;
    }
    const runApproval = (async () => {
      const permissionScope = capability === 'terminalExec' ? 'shell' : 'quick_chat_folder';
      const { approval, decision } = approvalBroker.requestApproval({
        ...(workspaceId ? { workspaceId } : {}),
        runId, nodeId: `quick_chat:${conversationId}`, mode: 'quick_chat', conversationId,
        capability, toolName: call.name, targetPreview: meta?.targetPreview || preview,
        folderPath: scopeFolder, permissionScope, workingDir: scopeFolder,
        isDefaultTempDir: isInsideDir(scopeFolder, defaultTempDir), interactive: true, signal,
      });
      emitStatus({ state: 'TOOL_APPROVAL_REQUIRED', ...approval });
      const res = await decision;
      if (!res.approved) {
        emitStatus({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: false, alwaysAllow: false, reason: res.reason });
        return { allowed: false, reason: res.reason || `User denied "${call.name}" in Quick Chat.` };
      }
      const finalDir = res.workingDir?.trim() ? resolve(res.workingDir.trim()) : scopeFolder;
      if (finalDir.includes('\0') || isProtectedPathOrCommand(finalDir).blocked) {
        emitStatus({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: false, alwaysAllow: false, reason: 'Protected folder denied.' });
        return { allowed: false, reason: `Access denied for protected folder "${finalDir}".` };
      }
      const shouldPersistDir = !conv?.workingDir || Boolean(res.alwaysAllow);
      const dirPatch = shouldPersistDir ? { workingDir: finalDir } : {};
      if (isFileCap) {
        sessionApprovedFolders.add(finalDir);
        if (shouldPersistDir || res.alwaysAllow) {
          quickChatStore.setWorkspacePolicy(conversationId, { ...dirPatch, ...(res.alwaysAllow ? { addCapability: 'fileRead' } : {}) });
          if (res.alwaysAllow) quickChatStore.setWorkspacePolicy(conversationId, { ...dirPatch, addCapability: 'fileWrite' });
        }
      } else {
        if (res.alwaysAllow && mcpKey) {
          sessionMcpTools.add(mcpKey);
          if (shouldPersistDir) quickChatStore.setWorkspacePolicy(conversationId, dirPatch);
        } else if (res.alwaysAllow && !meta?.mcpApprovalRequired) {
          sessionCaps.add(capability);
          quickChatStore.setWorkspacePolicy(conversationId, { ...dirPatch, addCapability: capability });
        } else if (shouldPersistDir) {
          quickChatStore.setWorkspacePolicy(conversationId, dirPatch);
        }
      }
      emitStatus({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: true, alwaysAllow: Boolean(res.alwaysAllow), workingDir: finalDir });
      return { allowed: true, approvedElevation: capability === 'terminalExec', workingDir: finalDir };
    })().finally(() => { inflightApprovals.delete(coalesceKey); });
    inflightApprovals.set(coalesceKey, runApproval);
    return runApproval;
  };
}
