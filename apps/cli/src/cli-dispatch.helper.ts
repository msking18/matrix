/**
 * @fileoverview Shared CLI help text, scope flag extraction (`--db`, `--cwd`, `--global-dir`),
 * piped stdin reading, and workspace-aware `blame`/`stats` execution.
 */

import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
  MatrixDatabase, ProvenanceRepository, UsageLedgerRepository, applyMigrations,
} from '../../../packages/storage/src/index.ts';
import { runMatrixBlameCommand, runMatrixStatsCommand } from './commands/blame-stats.cmd.ts';
import { SUPPORTED_PROVIDERS } from './commands/daemon-keys.cmd.ts';

/** Extracted global workspace/vault scope flags and remaining command arguments. */
export interface ExtractedScopeFlags {
  dbPath: string; explicitDb: boolean; cwd: string; globalDir?: string; standalone: boolean; args: string[]; error?: string;
}

/** Full Matrix CLI usage reference printed for `--help`, `-h`, and bare TTY invocations. */
export const CLI_HELP = `Matrix CLI — Multi-Model Agentic Coding, Provenance & Zero-Trust Vault

Usage:
  matrix [options] -p <prompt>                 Run a headless agent turn (reads piped stdin)
  matrix [options] <command> [args...]         Run a Matrix CLI subcommand

Commands:
  run [prompt]                                 Run a headless agent turn (alias for -p)
  chat                                         Start an interactive streaming Matrix REPL
  keys list [--json]                           List stored API keys (masked hints & spend)
  keys add <provider> <label> (<key>|--stdin)  Seal an API key into the VaultEnclave
  keys remove <id> [--json]                    Revoke a stored API key and discovered models
  models <list|discover|default> [args]        Inspect, discover, or set default models
  config <get|set> [key] [value]               Read or update global Matrix settings
  memory <status|search> [query]               Inspect or query .ag-memory-mcp memory
  mcp <list|inspect|enable|disable|call>       Manage and invoke MCP servers & tools
  import <list|run> [args]                     Discover/import Antigravity, Claude Code, Codex
  nodes [--all] [--json]                       List DAG conversation nodes in this workspace
  diff [git-diff-args...]                      Show working-tree git diff or short status
  revert <nodeId> <turnId> [--json]            Roll back a DAG node to a prior turn checkpoint
  stats                                        Show model composition, ownership & Survival ROI
  blame <filePath>                             Show line-by-line AI/human attribution & cost
  reconcile [--json]                           Reconcile disk edits into provenance spans
  proxy <env|start> [--port N] [--shell S]     Emit proxy env vars or run Local Gateway Proxy
  env [--port N] [--shell S]                   Alias for "proxy env"
  daemon <start|stop|status> [--port N]        Manage the persistent Matrix background daemon
  mcp-serve [--token T] [--url U]              Serve Matrix tools over stdio MCP JSON-RPC
  tokens <list|create|revoke> [args]           Manage SHA-256 scoped API tokens
  webhooks <list|create|delete> [args]         Manage inbound/outbound HMAC webhooks
  plugin <list|install|enable|disable|...>     Manage Matrix Tier 1 & Tier 2 plugins
  macro <list|run> [args]                      List or run YAML developer macros
  automation <list|run|templates|inbox>        Manage scheduled/on-demand automations
  completion [powershell|bash|zsh]             Print shell tab-completion script

Flags:
  --db <path> | --cwd <dir> | --global-dir <dir> | --standalone
  -p, --print <prompt> | --output-format text|json|stream-json
  --provider <id> | -m, --model <id> | --thinking auto|off|low|medium|high|xhigh|max
  -c, --continue | --resume <nodeId> | --fork <nodeId> | --quick-chat
  --permissions read-only|supervised|autonomous | -y, --yes | --allow-tool <name,...>
  --max-steps <n> | --max-budget-usd <usd> | --no-confidence-gate | --json | --stdin | -v, --version | -h, --help

Providers: ${SUPPORTED_PROVIDERS.join(', ')}`;

/** Extracts `--db`, `--cwd`, and `--global-dir` flags while preserving subcommand arguments. */
export function stripScopeFlags(argv: string[], defaultCwd: string, defaultGlobalDir?: string): ExtractedScopeFlags {
  let cwd = resolve(defaultCwd), dbPath: string | undefined, explicitDb = false, stopFlags = false, standalone = false;
  let globalDir = defaultGlobalDir ? resolve(defaultGlobalDir) : undefined;
  const args: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (stopFlags) { args.push(token); continue; }
    if (token === '--') { stopFlags = true; args.push(token); continue; }
    if (token === '--standalone') { standalone = true; continue; }
    const eq = token.indexOf('='), flag = eq > 0 ? token.slice(0, eq) : token, inline = eq > 0 ? token.slice(eq + 1) : undefined;
    if (flag === '--db' || flag === '--cwd' || flag === '--global-dir') {
      const val = inline !== undefined ? inline : argv[i + 1];
      if (!val || (inline === undefined && val.startsWith('-'))) {
        return { dbPath: dbPath ?? join(cwd, '.matrix', 'matrix.db'), explicitDb, cwd, globalDir, standalone, args, error: `Missing path argument for ${flag}${inline !== undefined ? '=' : ''}.` };
      }
      if (inline === undefined) i++;
      if (flag === '--db') { dbPath = val; explicitDb = true; }
      else if (flag === '--cwd') cwd = resolve(val);
      else globalDir = resolve(val);
      continue;
    }
    args.push(token);
  }
  return { dbPath: dbPath ?? join(cwd, '.matrix', 'matrix.db'), explicitDb, cwd, globalDir, standalone, args };
}

/** Reads piped stdin text from injected `io.stdinText` or non-TTY `process.stdin`. */
export async function readPipedStdin(io?: { stdinText?: string }, allowProcessStdin = false): Promise<string | undefined> {
  if (io?.stdinText !== undefined) return io.stdinText;
  if (!allowProcessStdin || process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function resolveProjectId(db: MatrixDatabase, cwd: string): string {
  for (const table of ['conversation_nodes', 'provenance_spans', 'usage_ledger']) {
    const row = db.raw.prepare(`SELECT project_id FROM ${table} LIMIT 1`).get() as { project_id?: unknown } | undefined;
    if (row && typeof row.project_id === 'string' && row.project_id.length > 0) return row.project_id;
  }
  return basename(cwd) || 'matrix-workspace';
}

/** Executes `matrix stats` or `matrix blame <filePath>` with workspace-aware path normalization. */
export async function runBlameOrStats(
  args: string[], dbPath: string, cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const [cmd, targetArg] = args;
  if (cmd === 'blame') {
    const filePath = targetArg?.trim();
    if (!filePath || filePath.startsWith('-')) {
      return {
        exitCode: 1, stdout: '',
        stderr: filePath?.startsWith('-')
          ? `Unexpected flag "${filePath}" for blame. Usage: matrix blame <filePath>`
          : 'Missing required <filePath> argument. Usage: matrix blame <filePath>',
      };
    }
  }
  const db = new MatrixDatabase(dbPath);
  try {
    applyMigrations(db);
    const projectId = resolveProjectId(db, cwd), provRepo = new ProvenanceRepository(db);
    if (cmd === 'blame') {
      const filePath = targetArg!.trim();
      const fileContent = await readFile(isAbsolute(filePath) ? filePath : resolve(cwd, filePath), 'utf8');
      const result = runMatrixBlameCommand({ filePath, fileContent, spans: provRepo.listProjectSpans(projectId), workspaceDir: cwd });
      return { exitCode: 0, stdout: result.output, stderr: '' };
    }
    const result = runMatrixStatsCommand({ projectId, spans: provRepo.listProjectSpans(projectId), usageRows: new UsageLedgerRepository(db).listUsageByProject(projectId) });
    return { exitCode: 0, stdout: result.output, stderr: '' };
  } catch (err: unknown) {
    return { exitCode: 1, stdout: '', stderr: `Error running ${cmd}: ${err instanceof Error ? err.message : String(err)}` };
  } finally { db.close(); }
}
