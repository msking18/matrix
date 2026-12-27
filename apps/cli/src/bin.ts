/**
 * @fileoverview Runnable Matrix CLI binary entrypoint (`node --experimental-strip-types apps/cli/src/bin.ts`)
 * dispatching headless/REPL agent runs, Zero-Trust Vault keys, models/config/memory, MCP/import,
 * provenance (`blame`/`stats`/`reconcile`), DAG workflow, local proxy, and shell completions.
 */

import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MATRIX_VERSION } from '../../../packages/shared-types/src/index.ts';
import type { FetchLike } from '../../../packages/llm-gateway/src/index.ts';
import { CLI_HELP, readPipedStdin, runBlameOrStats, stripScopeFlags } from './cli-dispatch.helper.ts';
import { parseCliArgs } from './commands/cli-args.helper.ts';
import { runMatrixAgentHeadless } from './commands/agent-run.cmd.ts';
import { runMatrixAgentRepl } from './commands/agent-repl.cmd.ts';
import { runMatrixKeysCommand } from './commands/daemon-keys.cmd.ts';
import { runMatrixDaemonCommand } from './commands/daemon-lifecycle.cmd.ts';
import { runMatrixMcpServeCommand } from './commands/mcp-serve.cmd.ts';
import { runMatrixTokensCommand, runMatrixWebhooksCommand } from './commands/api-manage.cmd.ts';
import { runMatrixPluginCommand } from './commands/plugin.cmd.ts';
import { runMatrixAutomationCliCommand } from './commands/automation.cmd.ts';
import { tryAttachToDaemon } from './commands/daemon-attach.helper.ts';
import { runMatrixConfigCommand, runMatrixMemoryCommand, runMatrixModelsCommand } from './commands/models-config.cmd.ts';
import { runMatrixImportCommand, runMatrixMcpCommand } from './commands/mcp-import.cmd.ts';
import {
  runMatrixCompletionCommand, runMatrixDiffCommand, runMatrixNodesCommand,
  runMatrixProxyCommand, runMatrixReconcileCommand, runMatrixRevertCommand,
} from './commands/workflow-proxy.cmd.ts';

/** Injectable I/O and environment context for programmatic CLI execution and E2E testing. */
export interface CliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdinText?: string;
  promptLine?: (q: string) => Promise<string | null>;
  fetchFn?: FetchLike;
  ollamaBaseUrl?: string;
  globalDir?: string;
}

const formatOut = (write: (s: string) => void, text: string): void => {
  if (text) write(text.endsWith('\n') ? text : `${text}\n`);
};

/**
 * Parses CLI arguments and executes all Matrix CLI subcommands, headless `-p`/`run`
 * turns, and interactive `chat` REPL sessions, returning a process exit code.
 */
export async function runCliFromProcess(argv: string[], io?: CliIo): Promise<number> {
  const out = io?.stdout ?? ((s: string) => { process.stdout.write(s); });
  const err = io?.stderr ?? ((s: string) => { process.stderr.write(s); });
  const baseCwd = io?.cwd ?? process.cwd();
  const env = io?.env ?? process.env;
  const masterPassphrase = env.MATRIX_VAULT_PASSPHRASE || undefined;
  const emit = (res: { exitCode: number; stdout: string; stderr: string }): number => {
    formatOut(out, res.stdout);
    formatOut(err, res.stderr);
    return res.exitCode;
  };

  const scope = stripScopeFlags(argv, baseCwd, io?.globalDir);
  if (scope.error) { err(`${scope.error}\n`); return 1; }
  const { dbPath, explicitDb, cwd, globalDir, standalone, args } = scope;
  const allowProcessStdin = io === undefined;

  if (args.length === 0) {
    const piped = await readPipedStdin(io, allowProcessStdin);
    if (piped?.trim()) {
      const parsed = parseCliArgs([], cwd);
      if (globalDir) parsed.globalDir = globalDir;
      return runMatrixAgentHeadless(parsed, { stdout: out, stderr: err, stdinText: piped, fetchFn: io?.fetchFn, ollamaBaseUrl: io?.ollamaBaseUrl });
    }
    out(`${CLI_HELP}\n`);
    return 0;
  }

  const [cmd, ...rest] = args;
  if (cmd === '--version' || cmd === '-v') {
    out(`matrix ${MATRIX_VERSION}\n`);
    return 0;
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help' || (cmd !== 'diff' && (args.includes('--help') || args.includes('-h')))) {
    out(`${CLI_HELP}\n`);
    return 0;
  }

  if (cmd === 'stats' || cmd === 'blame') {
    if (!explicitDb) {
      const att = await tryAttachToDaemon({ cwd, standalone, env, fetchFn: io?.fetchFn });
      if (att?.workspaceId) {
        const res = cmd === 'blame' && rest[0] ? await att.client.getProvenanceBlame(att.workspaceId, rest[0]) : await att.client.getProvenanceTreemap(att.workspaceId);
        return emit({ exitCode: 0, stdout: JSON.stringify(res, null, 2), stderr: '' });
      }
    }
    return emit(await runBlameOrStats(args, dbPath, cwd));
  }
  if (cmd === 'keys') {
    const wantsStdin = rest.includes('--stdin');
    return emit(await runMatrixKeysCommand(rest, {
      dbPath: explicitDb ? dbPath : undefined, explicitDb, globalDir, masterPassphrase, cwd,
      ...(wantsStdin ? { stdin: io?.stdinText !== undefined ? io.stdinText : true } : {}),
    }));
  }
  if (cmd === 'models') return emit(await runMatrixModelsCommand(rest, { cwd, globalDir, masterPassphrase }));
  if (cmd === 'config') return emit(await runMatrixConfigCommand(rest, { cwd, globalDir, masterPassphrase }));
  if (cmd === 'memory') return emit(await runMatrixMemoryCommand(rest, { cwd, globalDir, masterPassphrase }));
  if (cmd === 'mcp') return emit(await runMatrixMcpCommand(rest, { cwd, dbPath: explicitDb ? dbPath : undefined, globalDir, masterPassphrase }));
  if (cmd === 'import') return emit(await runMatrixImportCommand(rest, { cwd, dbPath: explicitDb ? dbPath : undefined, globalDir, masterPassphrase }));
  if (cmd === 'nodes') {
    if (!explicitDb) {
      const att = await tryAttachToDaemon({ cwd, standalone, env, fetchFn: io?.fetchFn });
      if (att?.workspaceId) {
        const res = await att.client.listNodes(att.workspaceId);
        return emit({ exitCode: 0, stdout: JSON.stringify(res.nodes, null, 2), stderr: '' });
      }
    }
    return emit(await runMatrixNodesCommand(rest, { cwd, dbPath: explicitDb ? dbPath : undefined, globalDir, masterPassphrase }));
  }
  if (cmd === 'diff') return emit(await runMatrixDiffCommand(rest, { cwd }));
  if (cmd === 'revert') return emit(await runMatrixRevertCommand(rest, { cwd, dbPath: explicitDb ? dbPath : undefined, globalDir, masterPassphrase }));
  if (cmd === 'reconcile') return emit(await runMatrixReconcileCommand(rest, { cwd, dbPath: explicitDb ? dbPath : undefined, globalDir, masterPassphrase }));
  if (cmd === 'proxy') return emit(await runMatrixProxyCommand(rest, { cwd, globalDir, masterPassphrase, onOutput: out }));
  if (cmd === 'env') return emit(await runMatrixProxyCommand(['env', ...rest], { cwd, globalDir, masterPassphrase }));
  if (cmd === 'daemon') return emit(await runMatrixDaemonCommand(rest, { globalDbPath: globalDir ? join(globalDir, 'global.db') : undefined }));
  if (cmd === 'mcp-serve') return emit(await runMatrixMcpServeCommand(rest, { stdout: out, stderr: err, stdinText: io?.stdinText, env, fetchFn: io?.fetchFn }));
  if (cmd === 'tokens') return emit(await runMatrixTokensCommand(rest, { cwd, globalDir, masterPassphrase, standalone, env, fetchFn: io?.fetchFn }));
  if (cmd === 'webhooks') return emit(await runMatrixWebhooksCommand(rest, { cwd, globalDir, masterPassphrase, standalone, env, fetchFn: io?.fetchFn }));
  if (cmd === 'plugin') return emit(await runMatrixPluginCommand(rest, { cwd, globalDir, masterPassphrase }));
  if (cmd === 'macro') return emit(await runMatrixAutomationCliCommand('macro', rest, { cwd, globalDir, masterPassphrase }));
  if (cmd === 'automation') return emit(await runMatrixAutomationCliCommand('automation', rest, { cwd, globalDir, masterPassphrase }));
  if (cmd === 'completion') return emit(runMatrixCompletionCommand(rest));

  if (cmd === 'chat' || cmd === 'run' || cmd.startsWith('-')) {
    let parsed;
    try { parsed = parseCliArgs(argv, baseCwd); }
    catch (e: unknown) { err(`${e instanceof Error ? e.message : String(e)}\n`); return 1; }
    if (!parsed.globalDir && io?.globalDir) parsed.globalDir = resolve(io.globalDir);
    if (parsed.help) { out(`${CLI_HELP}\n`); return 0; }
    if (parsed.subcommand === 'chat') {
      return runMatrixAgentRepl(parsed, { stdout: out, stderr: err, promptLine: io?.promptLine, fetchFn: io?.fetchFn, ollamaBaseUrl: io?.ollamaBaseUrl });
    }
    if (parsed.subcommand === 'run' || parsed.printPrompt !== undefined) {
      const stdinText = await readPipedStdin(io, allowProcessStdin);
      return runMatrixAgentHeadless(parsed, { stdout: out, stderr: err, stdinText, fetchFn: io?.fetchFn, ollamaBaseUrl: io?.ollamaBaseUrl });
    }
    if (parsed.subcommand === undefined) {
      const stdinText = await readPipedStdin(io, allowProcessStdin);
      if (stdinText?.trim()) {
        return runMatrixAgentHeadless(parsed, { stdout: out, stderr: err, stdinText, fetchFn: io?.fetchFn, ollamaBaseUrl: io?.ollamaBaseUrl });
      }
      out(`${CLI_HELP}\n`);
      return 0;
    }
    err(`Unknown subcommand "${parsed.subcommand}". Run "matrix --help" for available commands.\n`);
    return 2;
  }

  err(`Unknown subcommand "${cmd}". Run "matrix --help" for available commands.\n`);
  return 2;
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
  runCliFromProcess(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; },
  );
}
