/**
 * @fileoverview Windows-safe stdio JSON-RPC MCP session primitives: a long-lived
 * {@link StdioMcpHandle} (`openStdioMcpSession`, used by the persistent session pool) and the
 * one-shot `runStdioMcpSession` wrappers (`apps/desktop`, ADR D12 & D14).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { resolveSandboxSpawnSpec } from '../../../../../packages/sandbox/src/index.ts';
import { createCleanProcessEnv } from '../../../../../packages/security-vault/src/index.ts';
import {
  DEFAULT_MCP_TIMEOUT_MS, inspectViaRpc, isRecord, MCP_INIT_PARAMS, McpRpcError,
  type McpRpcClient, type McpServerInspectResult, type StdioMcpSessionOptions,
} from './mcp-client-stdio.helper.ts';

const optStr = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const isWinCmdShim = (cmd: string): boolean =>
  process.platform === 'win32' && (/\.(cmd|bat)$/i.test(cmd) || /^(npx|npm|pnpm|pnpx|yarn|yarnpkg|corepack)$/i.test(cmd.trim()));
const quoteWinArg = (arg: string): string => /[\s"&|<>^%!()=,;]/.test(arg) || !arg ? `"${arg.replace(/"/g, '\\"')}"` : arg;

/** Kills a spawned MCP server and its descendants (Windows `cmd /c npx ...` shims leave grandchildren such as Chrome). */
export function killProcessTree(child: ChildProcess, sync = false): void {
  const pid = child.pid;
  try {
    if (process.platform === 'win32' && pid) {
      const args = ['/pid', String(pid), '/T', '/F'];
      if (sync) spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
      else spawn('taskkill', args, { stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
    }
  } catch { /* ignore */ }
  try { child.kill(); child.unref?.(); } catch { /* ignore */ }
}

/** Initialized stdio MCP server connection that stays alive until {@link StdioMcpHandle.close}. */
export interface StdioMcpHandle {
  readonly rpc: McpRpcClient;
  readonly pid?: number;
  /** `true` once the child exited or `close()` ran; a closed handle can never be reused. */
  readonly closed: boolean;
  /** Overrides the per-request timeout used for subsequent requests. */
  setRequestTimeout(ms: number): void;
  close(): void;
  /** Synchronous tree-kill for `process.on('exit')` hooks. */
  killSync(): void;
}

/** Spawns a clean-room stdio MCP server and completes `initialize` -> `notifications/initialized`. */
export async function openStdioMcpSession(opts: StdioMcpSessionOptions & { initTimeoutMs?: number }): Promise<StdioMcpHandle> {
  const command = opts.command?.trim();
  if (!command) throw new Error('Stdio MCP command is required');
  const args = opts.args ?? [];
  let reqTimeoutMs = opts.initTimeoutMs ?? opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = { ...createCleanProcessEnv(process.env), ...(opts.env ?? {}) };
  const spawnOpts = { env, ...(opts.cwd ? { cwd: opts.cwd } : {}), stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], windowsHide: true };
  let child: ChildProcess;
  if (opts.sandboxPolicy) {
    const cmdLine = [command, ...args].map((a) => (/[\s"'$`]/.test(a) ? JSON.stringify(a) : a)).join(' ');
    const spec = resolveSandboxSpawnSpec({
      command: cmdLine,
      cwd: opts.cwd ?? process.cwd(),
      policy: opts.sandboxPolicy,
    });
    if (spec.blocked || spec.actualTier === 'FAIL_CLOSED') {
      throw new Error(`MCP stdio server blocked by sandbox policy: ${spec.fallbackReason ?? 'no sandbox backend available'}`);
    }
    child = spawn(spec.file, spec.args, { ...spawnOpts, shell: spec.shell });
  } else {
    child = isWinCmdShim(command)
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[command, ...args].map(quoteWinArg).join(' ')}"`], { ...spawnOpts, windowsVerbatimArguments: true })
      : spawn(command, args, spawnOpts);
  }

  let nextId = 1, buf = '', stderr = '', stderrBuf = '', closed = false;
  const pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const failAll = (err: Error): void => { for (const [id, p] of pending) { pending.delete(id); p.reject(err); } };
  const flushStderr = (flushTail = false): void => {
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = flushTail ? '' : (lines.pop() ?? '');
    for (const line of lines) { const t = line.trimEnd(); if (t) opts.onStderrLine?.(t); }
  };

  child.stderr?.on('data', (c: Buffer) => {
    const chunk = c.toString('utf8');
    if (stderr.length < 600) stderr += chunk;
    stderrBuf += chunk;
    flushStderr(false);
  });
  child.stdin?.on('error', () => { /* EPIPE after server exit is surfaced via pending requests */ });
  child.on('error', (err) => { closed = true; flushStderr(true); failAll(err instanceof Error ? err : new Error(String(err))); });
  child.on('exit', (code) => {
    const was = closed; closed = true; flushStderr(true);
    if (!was) { opts.onExit?.(code); failAll(new Error(`MCP stdio exited (${code ?? 'null'})${stderr.trim() ? `: ${stderr.trim()}` : ''}`)); }
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      let msg: unknown;
      try { msg = JSON.parse(t); } catch { continue; }
      if (!isRecord(msg) || typeof msg.id !== 'number') continue;
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      if (isRecord(msg.error)) waiter.reject(new McpRpcError(String(msg.error.message ?? 'MCP RPC error'), typeof msg.error.code === 'number' ? msg.error.code : undefined));
      else waiter.resolve(isRecord(msg.result) ? msg.result : {});
    }
  });

  const close = (): void => {
    const was = closed;
    closed = true; failAll(new Error('MCP stdio session closed'));
    try { child.stdin?.end(); } catch { /* ignore */ }
    for (const s of [child.stdin, child.stdout, child.stderr]) try { s?.destroy(); } catch { /* ignore */ }
    if (!was || child.exitCode === null) killProcessTree(child);
  };

  const rpc: McpRpcClient = {
    request(method, params) {
      return new Promise((resolve, reject) => {
        if (closed || !child.stdin?.writable) return reject(new Error(`MCP stdio stdin is not writable for ${method}`));
        const id = nextId++, ms = reqTimeoutMs;
        const timer = setTimeout(() => { if (pending.delete(id)) reject(new Error(`Stdio MCP session timed out after ${ms}ms`)); }, ms);
        pending.set(id, { resolve: (r) => { clearTimeout(timer); resolve(r); }, reject: (e) => { clearTimeout(timer); reject(e); } });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`);
      });
    },
    notify(method, params) {
      if (!closed && child.stdin?.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })}\n`);
    },
  };

  try {
    const initRes = await rpc.request('initialize', MCP_INIT_PARAMS);
    if (isRecord(initRes.serverInfo)) rpc.serverInfo = initRes.serverInfo;
    if (isRecord(initRes.capabilities)) rpc.capabilities = initRes.capabilities;
    if (optStr(initRes.instructions)) rpc.instructions = optStr(initRes.instructions);
    rpc.notify('notifications/initialized');
    reqTimeoutMs = opts.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  } catch (err) { close(); throw err; }

  return {
    rpc, get pid() { return child.pid; }, get closed() { return closed; },
    setRequestTimeout(ms: number) { if (ms > 0) reqTimeoutMs = ms; },
    close, killSync: () => { closed = true; killProcessTree(child, true); },
  };
}

/** Spawns a clean-room stdio MCP server, completes the handshake, runs `fn`, then tears the server down. */
export async function runStdioMcpSession<T>(opts: StdioMcpSessionOptions, fn: (rpc: McpRpcClient) => Promise<T>): Promise<T> {
  const handle = await openStdioMcpSession(opts);
  try { return await fn(handle.rpc); } finally { handle.close(); }
}

export const inspectStdioMcpServer = (opts: StdioMcpSessionOptions): Promise<McpServerInspectResult> => runStdioMcpSession(opts, (rpc) => inspectViaRpc(rpc));
export const callStdioMcpTool = (opts: StdioMcpSessionOptions, name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => runStdioMcpSession(opts, (rpc) => rpc.request('tools/call', { name, arguments: args ?? {} }));
export const readStdioMcpResource = (opts: StdioMcpSessionOptions, uri: string): Promise<Record<string, unknown>> => runStdioMcpSession(opts, (rpc) => rpc.request('resources/read', { uri }));
export const getStdioMcpPrompt = (opts: StdioMcpSessionOptions, name: string, args?: Record<string, string>): Promise<Record<string, unknown>> => runStdioMcpSession(opts, (rpc) => rpc.request('prompts/get', { name, ...(args ? { arguments: args } : {}) }));
