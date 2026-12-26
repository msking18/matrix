/**
 * @fileoverview Mode-scoped agent tool definitions (`project` vs permission-gated `quick_chat`)
 * and compact unified diff formatting for pre/post-edit tool events.
 */
import { isQuickChatMode } from '../../../ipc/harness-contracts.ts';
import type { NormalizedToolDefinition } from '../../../../../../packages/shared-types/src/index.ts';
import {
  BACKGROUND_COMMAND_TOOLS,
  def,
  DIAGNOSTICS_AND_GIT_TOOLS,
  FS_TOOL_PROPS,
  QUICK_CHAT_SPAWN_SUBAGENT_TOOL,
  QUICK_CHAT_SUBAGENT_CONTROL_TOOLS,
  MCP_META_TOOLS,
  PROJECT_EXTRA_TOOLS,
  TARGET_DIR_PROP,
  VALID_MEMORY_CATEGORIES,
} from './agent-tools-schemas.helper.ts';
import { QUICK_CHAT_TASK_TOOLS, PROJECT_TASK_TOOLS } from './agent-tools-tasks.helper.ts';
import { SWARM_COORDINATOR_TOOLS } from './agent-tools-swarm.helper.ts';

export { VALID_MEMORY_CATEGORIES };

const COMMON_UTILITY_TOOLS = (memoryDesc: string): NormalizedToolDefinition[] => [
  def('inspect_attachment', 'Inspect text or metadata of an attached file or image.', {
    name: { type: 'string', description: 'Attached file name (or partial match) to inspect.' },
  }, ['name']),
  def('inspect_image', 'Visually inspect a local image/screenshot file or the latest captured browser preview frame.', {
    filePath: { type: 'string', description: 'Optional path to a PNG/JPEG/WebP/GIF image file to inspect.' },
    source: { type: 'string', enum: ['file', 'browser_preview'], description: 'Use "browser_preview" to inspect the latest browser screenshot without a filePath.' },
  }),
  def('load_skill', 'Load a matching SKILL.md manifest.', {
    name: { type: 'string', description: 'Skill name (or partial match) to load.' },
  }, ['name']),
  def('list_capabilities', 'List available tools, installed skills (SKILL.md), and configured MCP servers (pass query/limit to filter skills).', {
    query: { type: 'string', description: 'Optional keyword to filter skills by name or description.' },
    limit: { type: 'number', description: 'Maximum skills to return (1-100, default 25).' },
  }),
  ...MCP_META_TOOLS,
  def('search_memory', memoryDesc, {
    query: { type: 'string', description: 'Optional search query across titles, summaries, tags, and files.' },
    category: { type: 'string', enum: [...VALID_MEMORY_CATEGORIES], description: 'Optional memory category filter.' },
    limit: { type: 'number', description: 'Optional maximum number of records to return.' },
  }),
  def('search_chat_history', 'Search earlier turns of the current chat transcript when cold-resume compaction omitted older messages.', {
    query: { type: 'string', description: 'Keyword or phrase to search for across earlier chat turns.' },
    role: { type: 'string', enum: ['user', 'assistant', 'system'], description: 'Optional role filter.' },
    limit: { type: 'number', description: 'Maximum matches to return (1-25, default 8).' },
  }, ['query']),
  def('read_turn', 'Read the exact content of an earlier turn in the current chat by turnIndex or turnId (paginated, max 12,000 chars per call).', {
    turnIndex: { type: 'number', description: 'Zero-based turn index to read.' },
    turnId: { type: 'string', description: 'Turn ID to read (alternative to turnIndex).' },
    charOffset: { type: 'number', description: 'Character offset for pagination (default 0).' },
    maxChars: { type: 'number', description: 'Maximum characters to return (256-12000, default 12000).' },
  }),
  def('web_search', 'Search the public internet using built-in headless search and return top result titles, URLs, and snippets.', {
    query: { type: 'string', description: 'Search query string.' },
    limit: { type: 'number', description: 'Maximum results to return (1-15, default 8).' },
    freshness: { type: 'string', enum: ['day', 'week', 'month'], description: 'Optional recency filter (day, week, month) for current news/events.' },
  }, ['query']),
  def('web_browse', 'Fetch and extract readable text + links from a public http(s) webpage using built-in headless Chrome (with fetch fallback).', {
    url: { type: 'string', description: 'Public http:// or https:// URL to browse.' },
    useHeadless: { type: 'boolean', description: 'Use headless Chrome/Edge DOM rendering when available (default true).' },
    maxChars: { type: 'number', description: 'Maximum extracted text characters (1000-20000, default 12000).' },
  }, ['url']),
  def('get_usage_and_budget', 'Inspect live token usage, cost, context utilization, remaining user budget ceilings, and active sub-agent/swarm spend.', {
    includeDelegations: { type: 'boolean', description: 'Include active sub-agent and swarm budget/spend breakdowns (default true).' },
  }),
  def('ask_user', 'Pause mid-turn to ask the user a clarifying question with optional selectable choices and/or free-text input.', {
    question: { type: 'string', description: 'Clear, concise question for the user.' },
    context: { type: 'string', description: 'Optional brief context explaining why this decision matters.' },
    options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label'] }, description: 'Optional selectable choices (up to 8).' },
    allowFreeText: { type: 'boolean', description: 'Allow typing a custom answer (default true).' },
    multiSelect: { type: 'boolean', description: 'Allow selecting multiple options (default false).' },
    placeholder: { type: 'string', description: 'Optional placeholder text for the free-text input.' },
  }, ['question']),
];

const withTargetDir = (props: Record<string, unknown>): Record<string, unknown> => ({ ...props, ...TARGET_DIR_PROP });

export const PROJECT_TOOLS: NormalizedToolDefinition[] = [
  def('read_file', 'Read a workspace file by relative path with line numbers and bounded output. Not for finding unknown paths — use list_files or search_files first.', FS_TOOL_PROPS.read_file, ['filePath']),
  def('list_files', 'List workspace files respecting .gitignore and workspace folder scope.', FS_TOOL_PROPS.list_files),
  def('search_files', 'Search text or regex across workspace files respecting .gitignore.', FS_TOOL_PROPS.search_files, ['query']),
  def('write_file', 'Create a new workspace file or overwrite an entire existing file (pre-edit snapshot saved automatically). Not for small targeted edits — use edit_file or multi_edit instead.', FS_TOOL_PROPS.write_file, ['filePath', 'content']),
  def('edit_file', 'Apply one targeted oldText/newText replacement to an existing workspace file (pre-edit snapshot saved automatically). Not for multiple edits in one file (use multi_edit) or new files (use write_file).', FS_TOOL_PROPS.edit_file, ['filePath']),
  def('multi_edit', 'Apply multiple sequential oldText/newText edits atomically to a single file (pre-edit snapshot saved automatically). Not for single replacements — use edit_file.', FS_TOOL_PROPS.multi_edit, ['filePath', 'edits']),
  def('move_file', 'Move or rename a file within the workspace (pre-edit snapshots saved for source and destination).', FS_TOOL_PROPS.move_file, ['sourcePath', 'destinationPath']),
  def('delete_file', 'Delete a workspace file with a pre-edit rollback snapshot.', FS_TOOL_PROPS.delete_file, ['filePath']),
  def('run_shell', 'Run one shell command via the Tier-4 AST sandbox. Not for reading/searching/editing files — use read_file, search_files, write_file, or edit_file instead.', FS_TOOL_PROPS.run_shell, ['command']),
  ...COMMON_UTILITY_TOOLS('Search project and global .ag-memory-mcp memory.'),
  ...PROJECT_TASK_TOOLS,
  ...DIAGNOSTICS_AND_GIT_TOOLS,
  ...PROJECT_EXTRA_TOOLS,
  ...SWARM_COORDINATOR_TOOLS,
];

export const QUICK_CHAT_TOOLS: NormalizedToolDefinition[] = [
  def('read_file', 'Read a file from the approved Quick Chat folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.read_file), ['filePath']),
  def('list_files', 'List files in the approved Quick Chat folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.list_files)),
  def('search_files', 'Search text or regex across files in the approved Quick Chat folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.search_files), ['query']),
  def('write_file', 'Create or overwrite a file in the approved Quick Chat folder (requires explicit user approval; defaults to Matrix temp folder).', withTargetDir(FS_TOOL_PROPS.write_file), ['filePath', 'content']),
  def('edit_file', 'Edit or create a file in the approved Quick Chat folder (requires explicit user approval; defaults to Matrix temp folder).', withTargetDir(FS_TOOL_PROPS.edit_file), ['filePath']),
  def('multi_edit', 'Apply multiple sequential oldText/newText edits atomically in the approved Quick Chat folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.multi_edit), ['filePath', 'edits']),
  def('move_file', 'Move or rename a file in the approved Quick Chat folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.move_file), ['sourcePath', 'destinationPath']),
  def('delete_file', 'Delete a file in the approved Quick Chat folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.delete_file), ['filePath']),
  def('run_shell', 'Execute a command via the Tier-4 AST sandbox in the approved Quick Chat folder (requires explicit user approval).', withTargetDir(FS_TOOL_PROPS.run_shell), ['command']),
  ...BACKGROUND_COMMAND_TOOLS.map((t) => (t.name === 'start_background_command' ? { ...t, parametersSchema: { ...t.parametersSchema, properties: withTargetDir(t.parametersSchema.properties as Record<string, unknown>) } } : t)),
  ...COMMON_UTILITY_TOOLS('Search global .ag-memory-mcp memory.'),
  ...QUICK_CHAT_TASK_TOOLS,
  QUICK_CHAT_SPAWN_SUBAGENT_TOOL,
  ...QUICK_CHAT_SUBAGENT_CONTROL_TOOLS,
];

const BUILTIN_MEMORY_TOOLS = new Set([
  'search_memory', 'save_project_memory', 'get_file_memories', 'check_dead_ends', 'record_dead_end',
]);

/** Returns the tool catalog permitted for `'project'` or `'quick_chat'` (or legacy `'impromptu'`) execution. */
export function getModeToolDefinitions(mode: 'project' | 'quick_chat' | 'impromptu', opts?: { includeBuiltinMemory?: boolean }): NormalizedToolDefinition[] {
  const base = isQuickChatMode(mode) ? QUICK_CHAT_TOOLS : PROJECT_TOOLS; // DEV_COMPAT(MX-141)
  const filtered = opts?.includeBuiltinMemory === false ? base.filter((t) => !BUILTIN_MEMORY_TOOLS.has(t.name)) : base;
  return filtered.map((t) => ({ ...t }));
}

/** Builds a compact unified diff snippet and 1-based edited line range. */
export function buildCompactDiff(
  relPath: string,
  prevText: string,
  nextText: string,
): { diffText: string; startLine: number; endLine: number } {
  const a = prevText === '' ? [] : prevText.replace(/\r?\n$/, '').split(/\r?\n/);
  const b = nextText === '' ? [] : nextText.replace(/\r?\n$/, '').split(/\r?\n/);
  let p = 0, s = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const pre = a.slice(Math.max(0, p - 2), p);
  const post = a.slice(a.length - s, a.length - s + 2);
  const oldMid = a.slice(p, a.length - s);
  const newMid = b.slice(p, b.length - s);
  const lines = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${Math.max(1, p - pre.length + 1)},${pre.length + oldMid.length + post.length} +${Math.max(1, p - pre.length + 1)},${pre.length + newMid.length + post.length} @@`,
    ...pre.map((l) => ` ${l}`),
    ...oldMid.map((l) => `-${l}`),
    ...newMid.map((l) => `+${l}`),
    ...post.map((l) => ` ${l}`),
  ];
  return { diffText: lines.slice(0, 80).join('\n'), startLine: p + 1, endLine: Math.max(p + 1, p + newMid.length) };
}
