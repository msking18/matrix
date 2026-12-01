/**
 * @fileoverview Public barrel exports for `@matrix/cli`.
 */

export { executeMatrixCli } from './cli-runner.ts';
export type { CliCommandResult, CliExecutionContext } from './cli-runner.ts';

export { CLI_HELP, readPipedStdin, runBlameOrStats, stripScopeFlags } from './cli-dispatch.helper.ts';
export type { ExtractedScopeFlags } from './cli-dispatch.helper.ts';

export {
  runMatrixBlameCommand,
  runMatrixStatsCommand,
} from './commands/blame-stats.cmd.ts';
export type {
  BlameCommandParams,
  BlameCommandResult,
  StatsCommandParams,
  StatsCommandResult,
} from './commands/blame-stats.cmd.ts';

export {
  SUPPORTED_PROVIDERS,
  isValidProviderId,
  readSecretFromStdin,
  runMatrixKeysAddCommand,
  runMatrixKeysCommand,
  runMatrixKeysListCommand,
  runMatrixKeysRemoveCommand,
} from './commands/daemon-keys.cmd.ts';
export type {
  KeysAddCommandOptions,
  KeysAddCommandResult,
  KeysDispatchOptions,
  KeysListCommandOptions,
  KeysListCommandResult,
  KeysRemoveCommandOptions,
  KeysRemoveCommandResult,
  MaskedCliKeySummary,
  VaultRoutingOptions,
} from './commands/daemon-keys.cmd.ts';

export { parseCliArgs } from './commands/cli-args.helper.ts';
export type { CliOutputFormat, CliPermissionMode, ParsedCliArgs } from './commands/cli-args.helper.ts';

export { resolveAgentTarget, runMatrixAgentHeadless } from './commands/agent-run.cmd.ts';
export type { AgentRunIo, ResolvedAgentTarget } from './commands/agent-run.cmd.ts';

export { runMatrixAgentRepl } from './commands/agent-repl.cmd.ts';
export type { AgentReplIo } from './commands/agent-repl.cmd.ts';

export {
  runMatrixConfigCommand,
  runMatrixMemoryCommand,
  runMatrixModelsCommand,
} from './commands/models-config.cmd.ts';
export type { CliSubcommandResult, ModelsConfigCommandOptions } from './commands/models-config.cmd.ts';

export { runMatrixImportCommand, runMatrixMcpCommand } from './commands/mcp-import.cmd.ts';
export type { McpImportCommandOptions } from './commands/mcp-import.cmd.ts';

export {
  runMatrixCompletionCommand,
  runMatrixDiffCommand,
  runMatrixNodesCommand,
  runMatrixProxyCommand,
  runMatrixReconcileCommand,
  runMatrixRevertCommand,
} from './commands/workflow-proxy.cmd.ts';
export type { WorkflowCommandOptions } from './commands/workflow-proxy.cmd.ts';

export { runCliFromProcess } from './bin.ts';
export type { CliIo } from './bin.ts';
export { runMatrixDaemonCommand } from './commands/daemon-lifecycle.cmd.ts';
export type { DaemonCommandOptions } from './commands/daemon-lifecycle.cmd.ts';
