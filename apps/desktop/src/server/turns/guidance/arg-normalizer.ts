/**
 * @fileoverview Liberal-input argument normalizer for agent tool calls.
 * Repairs trivial alias/type mistakes without ever changing semantic meaning or path scope.
 */
import type { NormalizedToolCall } from '../../../../../../packages/shared-types/src/index.ts';

const FILE_PATH_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'multi_edit', 'delete_file']);
const TRIM_KEYS = ['filePath', 'path', 'dirPath', 'targetDir', 'sourcePath', 'destinationPath', 'subagentId', 'swarmId', 'taskId'] as const;
const NUM_KEYS = ['startLine', 'endLine', 'limit', 'maxDepth', 'offset', 'timeoutMs', 'contextLines', 'budgetUsd', 'budgetTokens', 'maxSteps'] as const;
const BOOL_KEYS = ['replaceAll', 'isRegex', 'background', 'overwrite', 'includeDirs'] as const;
const ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['file_path', 'filePath'],
  ['old_text', 'oldText'],
  ['new_text', 'newText'],
  ['target_dir', 'targetDir'],
  ['dir_path', 'dirPath'],
  ['replace_all', 'replaceAll'],
  ['start_line', 'startLine'],
  ['end_line', 'endLine'],
  ['source_path', 'sourcePath'],
  ['destination_path', 'destinationPath'],
  ['subagent_id', 'subagentId'],
  ['swarm_id', 'swarmId'],
  ['task_id', 'taskId'],
  ['timeout_ms', 'timeoutMs'],
  ['max_depth', 'maxDepth'],
  ['context_lines', 'contextLines'],
  ['is_regex', 'isRegex'],
  ['include_dirs', 'includeDirs'],
];

/** Normalizes trivial argument aliases, whitespace on paths/IDs, and stringified numbers/booleans. */
export function normalizeToolArguments(call: NormalizedToolCall): { call: NormalizedToolCall; repairs: string[] } {
  const raw = call.arguments;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { call, repairs: [] };
  }

  const next: Record<string, unknown> = { ...raw };
  const repairs: string[] = [];

  for (const [alias, canonical] of ALIASES) {
    if (next[canonical] === undefined && next[alias] !== undefined) {
      next[canonical] = next[alias];
      delete next[alias];
      repairs.push(`alias:${alias}->${canonical}`);
    }
  }

  if (FILE_PATH_TOOLS.has(call.name) && next.filePath === undefined && next.path !== undefined) {
    next.filePath = next.path;
    delete next.path;
    repairs.push('alias:path->filePath');
  }

  for (const key of TRIM_KEYS) {
    const v = next[key];
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed !== v) {
        next[key] = trimmed;
        repairs.push(`trim:${key}`);
      }
    }
  }

  for (const key of NUM_KEYS) {
    const v = next[key];
    if (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim())) {
      const n = Number(v.trim());
      if (Number.isFinite(n)) {
        next[key] = n;
        repairs.push(`num:${key}`);
      }
    }
  }

  for (const key of BOOL_KEYS) {
    const v = next[key];
    if (typeof v === 'string') {
      const lower = v.trim().toLowerCase();
      if (lower === 'true' || lower === 'false') {
        next[key] = lower === 'true';
        repairs.push(`bool:${key}`);
      }
    }
  }

  if (repairs.length === 0) return { call, repairs };
  return { call: { ...call, arguments: next }, repairs };
}
