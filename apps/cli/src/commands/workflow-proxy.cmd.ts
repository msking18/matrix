/**
 * @fileoverview Headless CLI command handlers for `matrix nodes`, `matrix diff`,
 * `matrix revert`, `matrix reconcile`, `matrix proxy`, and `matrix completion`.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { join, resolve } from 'node:path';
import type { LLMChatRequest, ProviderId } from '../../../../packages/shared-types/src/index.ts';
import {
  AnthropicAdapter, GeminiAdapter, OpenAIAdapter, OpenAICompatAdapter, OpenRouterAdapter,
  UnifiedLocalAdapter, isOpenAICompatProvider,
} from '../../../../packages/llm-gateway/src/index.ts';
import { EphemeralTokenManager } from '../../../../packages/security-vault/src/index.ts';
import { DagRepository, MatrixDatabase, ProvenanceRepository, applyMigrations } from '../../../../packages/storage/src/index.ts';
import {
  GlobalRegistryService, LocalGatewayProxy, buildTerminalProxyEnv,
  reconcileWorkspaceDiskProvenance, revertConversationToTurn,
} from '../../../../packages/agent-runtime/src/index.ts';
import { resolveWorkspaceProjectId } from '../../../desktop/src/server/workspace/workspace-seed.ts';
import { WorkspaceSettingsStore } from '../../../desktop/src/server/workspace/workspace-settings-store.ts';
import type { CliSubcommandResult } from './models-config.cmd.ts';

export interface WorkflowCommandOptions {
  cwd?: string; dbPath?: string; globalDir?: string; globalDbPath?: string; masterPassphrase?: string;
  json?: boolean; port?: number; shell?: string; signal?: AbortSignal; onOutput?: (chunk: string) => void;
  onReady?: (info: { port: number; token: string; url: string; close: () => Promise<void> }) => void;
}

const LOCAL_PROVS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const SUBCMDS = 'stats blame keys models mcp config memory import nodes diff revert reconcile proxy env completion chat run init';
const FLAGS = '--db --json --provider --thinking --scope --source --read-only --forkable --port --shell --trust --stdin --all --help';

const openReg = (o: WorkflowCommandOptions) =>
  new GlobalRegistryService({ globalDbPath: o.globalDbPath ?? (o.globalDir ? join(o.globalDir, 'global.db') : undefined), masterPassphrase: o.masterPassphrase });
const resolveDb = (o: WorkflowCommandOptions, cwd: string): string => o.dbPath ?? join(cwd, '.matrix', 'matrix.db');
const dbMissing = (p: string): boolean => p !== ':memory:' && !p.startsWith('file:') && !existsSync(p);

function parseArgs(args: string[], valFlags: readonly string[], boolFlags: readonly string[]) {
  const pos: string[] = [], vals: Record<string, string> = {}, bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (boolFlags.includes(t)) { bools.add(t); continue; }
    const eq = t.indexOf('=');
    if (eq > 0 && valFlags.includes(t.slice(0, eq))) { vals[t.slice(0, eq)] = t.slice(eq + 1); continue; }
    if (valFlags.includes(t) && i + 1 < args.length) { vals[t] = args[++i]!; continue; }
    pos.push(t);
  }
  return { pos, vals, bools };
}

function fmtTable(headers: string[], rows: string[][]): string {
  const all = [headers, ...rows], w = headers.map((_, c) => all.reduce((m, r) => Math.max(m, (r[c] ?? '').length), 0));
  return all.map((r) => r.map((v, c) => v.padEnd(w[c])).join(' | ')).join('\n');
}

function inferProvider(modelId: string, fallback: ProviderId): ProviderId {
  const m = modelId.toLowerCase();
  if (m.includes('claude')) return 'anthropic';
  if (m.includes('gemini')) return 'gemini';
  if (/^(gpt|o1|o3|o4|chatgpt)/.test(m)) return 'openai';
  return m.includes('/') ? 'openrouter' : fallback;
}

/** Lists DAG conversation nodes from `<cwd>/.matrix/matrix.db`. */
export async function runMatrixNodesCommand(args: string[], opts: WorkflowCommandOptions = {}): Promise<CliSubcommandResult> {
  const { bools } = parseArgs(args, [], ['--json', '--all']);
  const json = Boolean(opts.json) || bools.has('--json'), cwd = resolve(opts.cwd ?? process.cwd()), dbPath = resolveDb(opts, cwd);
  if (dbMissing(dbPath)) return { exitCode: 0, stdout: json ? '[]' : 'Matrix DAG Nodes (0)\n  (no workspace database found)', stderr: '' };
  const db = new MatrixDatabase(dbPath);
  try {
    applyMigrations(db);
    const where = bools.has('--all') ? '' : 'WHERE archived_at IS NULL ';
    const rows = db.raw.prepare(`SELECT id, source, read_only, status, active_provider, active_model_id, title FROM conversation_nodes ${where}ORDER BY created_at ASC, id ASC`).all() as Array<Record<string, unknown>>;
    const nodes = rows.map((r) => ({ id: String(r.id), source: String(r.source ?? 'matrix'), readOnly: Boolean(r.read_only), status: String(r.status), provider: String(r.active_provider), modelId: String(r.active_model_id), title: String(r.title) }));
    if (json) return { exitCode: 0, stdout: JSON.stringify(nodes, null, 2), stderr: '' };
    if (nodes.length === 0) return { exitCode: 0, stdout: 'Matrix DAG Nodes (0)\n  (no conversation nodes)', stderr: '' };
    return { exitCode: 0, stderr: '', stdout: `Matrix DAG Nodes (${nodes.length})\n${fmtTable(['ID', 'Source', 'Mode', 'Status', 'Provider/Model', 'Title'], nodes.map((n) => [n.id, n.source, n.readOnly ? 'RO' : 'RW', n.status, `${n.provider}/${n.modelId}`, n.title]))}` };
  } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }; } finally { db.close(); }
}

/** Prints unified `git diff` (or concise `git status --short` when unstaged diff is empty). */
export async function runMatrixDiffCommand(args: string[], opts: WorkflowCommandOptions = {}): Promise<CliSubcommandResult> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  try {
    const diff = execFileSync('git', ['diff', ...args], { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
    if (diff) return { exitCode: 0, stdout: diff, stderr: '' };
    const status = execFileSync('git', ['status', '--short'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
    return { exitCode: 0, stdout: status || '(working tree clean)', stderr: '' };
  } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: `git diff failed: ${e instanceof Error ? e.message : String(e)}` }; }
}

/** Reverts a DAG conversation node to `targetTurnId`, rolling back checkpoints and provenance. */
export async function runMatrixRevertCommand(args: string[], opts: WorkflowCommandOptions = {}): Promise<CliSubcommandResult> {
  const { pos, vals, bools } = parseArgs(args, ['--node', '--turn'], ['--json']);
  const json = Boolean(opts.json) || bools.has('--json'), nodeId = vals['--node'] ?? pos[0], targetTurnId = vals['--turn'] ?? pos[1];
  if (!nodeId || !targetTurnId) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix revert <nodeId> <turnId> [--json]' };
  const cwd = resolve(opts.cwd ?? process.cwd()), dbPath = resolveDb(opts, cwd);
  if (dbMissing(dbPath)) return { exitCode: 1, stdout: '', stderr: `Workspace database not found: ${dbPath}` };
  const db = new MatrixDatabase(dbPath), reg = openReg(opts);
  try {
    applyMigrations(db);
    const res = await revertConversationToTurn({ db, workspaceDir: cwd, dagRepo: new DagRepository(db), quickChatStore: reg.quickChats, turnRunner: { abortAndAwaitScope: async () => false } }, { mode: 'project', nodeId, targetTurnId });
    return { exitCode: 0, stderr: '', stdout: json ? JSON.stringify(res, null, 2) : `Reverted ${res.revertedTurnCount} turn(s) on node ${nodeId} (restored ${res.restoredFiles.length} file(s))` };
  } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }; } finally { db.close(); reg.close(); }
}

/** Runs on-demand workspace disk provenance reconciliation and prints `{ renamed, deleted, reconciled }`. */
export async function runMatrixReconcileCommand(args: string[], opts: WorkflowCommandOptions = {}): Promise<CliSubcommandResult> {
  const { bools } = parseArgs(args, [], ['--json']);
  const json = Boolean(opts.json) || bools.has('--json'), cwd = resolve(opts.cwd ?? process.cwd()), dbPath = resolveDb(opts, cwd);
  if (dbMissing(dbPath)) return { exitCode: 1, stdout: '', stderr: `Workspace database not found: ${dbPath}` };
  const db = new MatrixDatabase(dbPath);
  try {
    applyMigrations(db);
    const spanRow = db.raw.prepare('SELECT project_id FROM provenance_spans LIMIT 1').get() as { project_id?: string } | undefined;
    const projectId = spanRow?.project_id || resolveWorkspaceProjectId(db);
    const res = reconcileWorkspaceDiskProvenance({ provRepo: new ProvenanceRepository(db), workspaceDir: cwd, projectId, foldersConfig: new WorkspaceSettingsStore(cwd).getSettings().folders });
    return { exitCode: 0, stderr: '', stdout: json ? JSON.stringify(res, null, 2) : `Reconciled provenance: renamed=${res.renamed}, deleted=${res.deleted}, reconciled=${res.reconciled}` };
  } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }; } finally { db.close(); }
}

/** Handles `matrix proxy env` and `matrix proxy start` backed by `~/.matrix/global.db` + `LocalGatewayProxy`. */
export async function runMatrixProxyCommand(args: string[], opts: WorkflowCommandOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { vals, bools } = parseArgs(rest, ['--port', '--shell', '--node', '--token'], ['--json']);
  const json = Boolean(opts.json) || bools.has('--json'), port = vals['--port'] !== undefined ? Number(vals['--port']) : (opts.port ?? 11435);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return { exitCode: 1, stdout: '', stderr: `Invalid port "${vals['--port'] ?? opts.port}".` };
  if (sub === 'env') {
    const shell = (vals['--shell'] ?? opts.shell ?? (process.platform === 'win32' ? 'powershell' : 'bash')).toLowerCase();
    const node = vals['--node'] ?? 'cli-passthrough';
    const token = vals['--token'] || new EphemeralTokenManager().issueToken({ pid: process.pid, apiKeyId: 'cli-env', conversationNodeId: node }).token;
    const envMap = buildTerminalProxyEnv({ port, ephemeralToken: token, conversationNodeId: node });
    if (json) return { exitCode: 0, stdout: JSON.stringify(envMap, null, 2), stderr: '' };
    return { exitCode: 0, stderr: '', stdout: Object.entries(envMap).map(([k, v]) => (shell === 'powershell' ? `$env:${k} = "${v}"` : `export ${k}="${v}"`)).join('\n') };
  }
  if (sub !== 'start') return { exitCode: 2, stdout: '', stderr: `Unknown proxy subcommand "${sub ?? ''}". Expected "env" or "start".` };

  const reg = openReg(opts), tokenManager = new EphemeralTokenManager();
  const active = reg.vault.keysRepo.listKeys().filter((k) => k.status === 'ACTIVE');
  const grant = tokenManager.issueToken({ pid: process.pid, apiKeyId: active[0]?.id ?? 'vault-auto', conversationNodeId: vals['--node'] ?? 'cli-proxy', ttlMs: 12 * 3600_000 });
  const executeTurn = async ({ request }: { request: LLMChatRequest }) => {
    const keys = reg.vault.keysRepo.listKeys().filter((k) => k.status === 'ACTIVE');
    const provider = inferProvider(request.modelId, keys[0]?.provider ?? 'openai');
    if (LOCAL_PROVS.has(provider)) return { provider, response: await new UnifiedLocalAdapter({ runtime: provider }).chat(request, null) };
    const key = keys.find((k) => k.provider === provider) ?? keys[0];
    if (!key) throw new Error(`No active vault API key available for provider "${provider}".`);
    const response = await reg.vault.enclave.withEphemeralSecret(key.encryptedKey, async (buf) => {
      const resolveSecret = async () => buf.toString('utf8');
      const adapter = key.provider === 'gemini' ? new GeminiAdapter({ resolveSecret }) : key.provider === 'anthropic' ? new AnthropicAdapter({ resolveSecret })
        : key.provider === 'openai' ? new OpenAIAdapter({ resolveSecret }) : key.provider === 'openrouter' ? new OpenRouterAdapter({ resolveSecret })
        : isOpenAICompatProvider(key.provider) ? new OpenAICompatAdapter({ provider: key.provider, resolveSecret }) : new UnifiedLocalAdapter({ runtime: key.provider });
      return adapter.chat(request, key.id);
    });
    return { provider: key.provider, response };
  };
  const proxy = new LocalGatewayProxy({ tokenManager, dlpFirewall: reg.vault.dlpFirewall, executeTurn });
  const readBody = (req: IncomingMessage) => new Promise<string>((ok, fail) => {
    const chunks: Buffer[] = []; let bytes = 0;
    req.on('data', (c: Buffer) => { bytes += c.length; if (bytes > 10_485_760) fail(new Error('Body too large')); else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8'))); req.on('error', fail);
  });
  const server = createServer(async (req, res) => {
    try {
      const r = await proxy.handleRequest({ method: req.method ?? 'GET', path: req.url ?? '/', headers: req.headers, body: await readBody(req) });
      res.writeHead(r.statusCode, r.headers); res.end(JSON.stringify(r.body));
    } catch (e: unknown) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: e instanceof Error ? e.message : String(e) } })); }
  });
  return new Promise<CliSubcommandResult>((resolveCmd) => {
    let closed = false;
    const shutdown = () => new Promise<void>((done) => {
      if (closed) { done(); return; } closed = true;
      process.off('SIGINT', onSig); process.off('SIGTERM', onSig); opts.signal?.removeEventListener('abort', onSig);
      tokenManager.revokeByPid(process.pid); server.close(() => { reg.close(); done(); });
    });
    const onSig = () => { void shutdown().then(() => resolveCmd({ exitCode: 0, stdout: 'Matrix Local Gateway Proxy stopped.', stderr: '' })); };
    server.on('error', (err) => { void shutdown().then(() => resolveCmd({ exitCode: 1, stdout: '', stderr: err.message })); });
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address(), boundPort = typeof addr === 'object' && addr ? addr.port : port, url = `http://127.0.0.1:${boundPort}`;
      const banner = `Matrix Local Gateway Proxy listening on ${url}\nEphemeral Token: ${grant.token}\nOPENAI_BASE_URL=${url}/v1\nANTHROPIC_BASE_URL=${url}\nPress Ctrl+C to stop.\n`;
      (opts.onOutput ?? ((s: string) => { process.stdout.write(s); }))(banner);
      process.once('SIGINT', onSig); process.once('SIGTERM', onSig); opts.signal?.addEventListener('abort', onSig, { once: true });
      opts.onReady?.({ port: boundPort, token: grant.token, url, close: async () => { await shutdown(); resolveCmd({ exitCode: 0, stdout: banner.trimEnd(), stderr: '' }); } });
    });
  });
}

/** Outputs shell tab-completion scripts (`powershell`, `bash`, `zsh`) for all Matrix CLI commands & flags. */
export function runMatrixCompletionCommand(args: string[]): CliSubcommandResult {
  const shell = (args[0] ?? (process.platform === 'win32' ? 'powershell' : 'bash')).toLowerCase();
  if (shell === 'powershell') {
    const items = `${SUBCMDS} ${FLAGS}`.split(' ').map((s) => `'${s}'`).join(',');
    return { exitCode: 0, stderr: '', stdout: `Register-ArgumentCompleter -Native -CommandName matrix -ScriptBlock {\n  param($w)\n  @(${items}) | Where-Object { $_ -like "$w*" } | ForEach-Object { [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_) }\n}` };
  }
  if (shell === 'bash') return { exitCode: 0, stderr: '', stdout: `_matrix_completions() {\n  COMPREPLY=( $(compgen -W "${SUBCMDS} ${FLAGS}" -- "\${COMP_WORDS[COMP_CWORD]}") )\n}\ncomplete -F _matrix_completions matrix` };
  if (shell === 'zsh') return { exitCode: 0, stderr: '', stdout: `#compdef matrix\n_matrix() {\n  local -a items=(${SUBCMDS} ${FLAGS})\n  _describe 'matrix' items\n}\ncompdef _matrix matrix` };
  return { exitCode: 1, stdout: '', stderr: `Unsupported shell "${shell}". Expected: powershell, bash, zsh` };
}
