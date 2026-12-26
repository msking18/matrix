/**
 * @fileoverview Dispatcher for MX-138 harness tools (`ask_user`, `get_diagnostics`,
 * `git_status`, `git_diff`, `git_commit`) and post-edit diagnostic reminder builder.
 */
import type { NormalizedToolCall } from '../../../../../../packages/shared-types/src/index.ts';
import type { WorkspaceFolderConfig } from '../../workspace/workspace-settings-store.ts';
import { runAskUserTool, type AskUserToolInput, type AskUserToolResult } from './ask-user-tool.helper.ts';
import { runGetDiagnostics, runQuickPostEditDiagnostic } from './diagnostics-tool.helper.ts';
import { runGitCommit, runGitDiff, runGitStatus } from './git-tools.helper.ts';
import { formatSystemReminder } from '../runtime/step-reminders.helper.ts';

export interface HarnessExtraToolCtx {
  mode: 'project' | 'quick_chat';
  askUser?: (input: AskUserToolInput) => Promise<AskUserToolResult>;
}

/** Dispatches `ask_user`, `get_diagnostics`, `git_status`, `git_diff`, and `git_commit`. */
export async function executeHarnessExtraTool(
  ctx: HarnessExtraToolCtx,
  call: NormalizedToolCall,
  opts: { wsDir: string; folders?: WorkspaceFolderConfig },
): Promise<{ output: string } | null> {
  const args = call.arguments ?? {};
  if (call.name === 'ask_user') return { output: await runAskUserTool(ctx.askUser, args) };
  if (call.name !== 'get_diagnostics' && call.name !== 'git_status' && call.name !== 'git_diff' && call.name !== 'git_commit') {
    return null;
  }
  if (ctx.mode === 'quick_chat') throw new Error(`Tool "${call.name}" requires a project workspace.`);
  if (!opts.wsDir) throw new Error(`Workspace directory required for tool "${call.name}".`);
  if (call.name === 'get_diagnostics') return { output: runGetDiagnostics(opts.wsDir, args, opts.folders) };
  if (call.name === 'git_status') return { output: runGitStatus(opts.wsDir) };
  if (call.name === 'git_diff') return { output: runGitDiff(opts.wsDir, args) };
  return { output: runGitCommit(opts.wsDir, args) };
}

/** Combines an optional post-edit syntax diagnostic warning with an existing reminder string. */
export function appendPostEditDiagnosticReminder(
  existingReminder: string | undefined,
  absPath: string,
  relPath: string,
): string | undefined {
  if (!absPath) return existingReminder;
  const diag = runQuickPostEditDiagnostic(absPath, relPath);
  if (!diag) return existingReminder;
  const loc = diag.line ? `:${diag.line}${diag.column ? `:${diag.column}` : ''}` : '';
  const diagLine = `Post-edit diagnostic [${diag.source}] ${diag.file}${loc}: ${diag.message}`;
  const notes = existingReminder ? [existingReminder, formatSystemReminder([diagLine])] : [formatSystemReminder([diagLine])];
  return notes.join('\n');
}
