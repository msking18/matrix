/**
 * @fileoverview Headless Matrix CLI command dispatcher supporting `blame`, `stats`,
 * and help output without interactive UI dependencies.
 */

import type { ProvenanceSpanRecord, UsageLedgerRecord } from '../../../packages/shared-types/src/index.ts';
import { runMatrixBlameCommand, runMatrixStatsCommand } from './commands/blame-stats.cmd.ts';
import { runMatrixDaemonCommand } from './commands/daemon-lifecycle.cmd.ts';

/** Dependency-injected runtime context for executing Matrix CLI commands. */
export interface CliExecutionContext {
  /** Active project identifier for stats reporting. */
  projectId: string;
  /** Reads a workspace file by relative or absolute path. */
  readFile(filePath: string): Promise<string>;
  /** Loads provenance spans for the active workspace. */
  loadSpans(): Promise<ProvenanceSpanRecord[]>;
  /** Loads usage ledger records for Code Survival ROI reporting. */
  loadUsage(): Promise<UsageLedgerRecord[]>;
}

/** Standard process-like result returned by {@link executeMatrixCli}. */
export interface CliCommandResult {
  /** Exit status code (`0` success, `1` operational/argument error, `2` unknown command). */
  exitCode: number;
  /** Standard output text. */
  stdout: string;
  /** Standard error text. */
  stderr: string;
}

const HELP_TEXT = [
  'Matrix Headless CLI',
  '',
  'Usage:',
  '  matrix blame <filePath>         Show line-by-line AI/human attribution, cost, DAG node, and AST symbol',
  '  matrix stats                    Show repository model composition, directory ownership, and Code Survival ROI',
  '  matrix daemon <start|stop|status>  Manage the persistent Matrix background daemon',
  '  matrix --help | -h              Show this help message',
].join('\n');

function isHelpFlag(arg: string | undefined): boolean {
  return arg === '--help' || arg === '-h';
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Executes a Matrix CLI invocation against an injected {@link CliExecutionContext}.
 */
export async function executeMatrixCli(
  argv: string[],
  context: CliExecutionContext,
): Promise<CliCommandResult> {
  if (argv.length === 0 || isHelpFlag(argv[0])) {
    return { exitCode: 0, stdout: HELP_TEXT, stderr: '' };
  }

  const [subcommand, ...rest] = argv;

  if (subcommand === 'blame') {
    if (isHelpFlag(rest[0])) {
      return { exitCode: 0, stdout: HELP_TEXT, stderr: '' };
    }
    const filePath = rest[0]?.trim();
    if (!filePath || filePath.startsWith('-')) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: filePath?.startsWith('-')
          ? `Unexpected flag "${filePath}" for blame. Usage: matrix blame <filePath>`
          : 'Missing required <filePath> argument. Usage: matrix blame <filePath>',
      };
    }

    try {
      const [fileContent, spans] = await Promise.all([
        context.readFile(filePath),
        context.loadSpans(),
      ]);
      const result = runMatrixBlameCommand({ filePath, fileContent, spans });
      return { exitCode: 0, stdout: result.output, stderr: '' };
    } catch (err: unknown) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Error running blame for "${filePath}": ${formatError(err)}`,
      };
    }
  }

  if (subcommand === 'stats') {
    if (isHelpFlag(rest[0])) {
      return { exitCode: 0, stdout: HELP_TEXT, stderr: '' };
    }

    try {
      const [spans, usageRows] = await Promise.all([
        context.loadSpans(),
        context.loadUsage(),
      ]);
      const result = runMatrixStatsCommand({
        projectId: context.projectId,
        spans,
        usageRows,
      });
      return { exitCode: 0, stdout: result.output, stderr: '' };
    } catch (err: unknown) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Error running stats: ${formatError(err)}`,
      };
    }
  }

  if (subcommand === 'daemon') {
    if (isHelpFlag(rest[0])) return { exitCode: 0, stdout: HELP_TEXT, stderr: '' };
    return runMatrixDaemonCommand(rest);
  }

  return {
    exitCode: 2,
    stdout: '',
    stderr: `Unknown subcommand "${subcommand}". Run "matrix --help" for available commands.`,
  };
}
