/**
 * @fileoverview Mode-scoped agent tool definitions (`project` vs permission-gated `impromptu`)
 * and compact unified diff formatting for pre/post-edit tool events.
 */
import type { NormalizedToolDefinition } from '../../../../../packages/shared-types/src/index.ts';
import {
  def,
  FS_TOOL_PROPS,
  MCP_META_TOOLS,
  PROJECT_EXTRA_TOOLS,
  TARGET_DIR_PROP,
  VALID_MEMORY_CATEGORIES,
} from './agent-tools-schemas.helper.ts';
import { IMPROMPTU_TASK_TOOLS, PROJECT_TASK_TOOLS } from './agent-tools-tasks.helper.ts';
import { SWARM_COORDINATOR_TOOLS } from './agent-tools-swarm.helper.ts';

export { VALID_MEMORY_CATEGORIES };

const COMMON_UTILITY_TOOLS = (memoryDesc: string): NormalizedToolDefinition[] => [
  def('inspect_attachment', 'Inspect text or metadata of an attached file or image.', {
    name: { type: 'string', description: 'Attached file name (or partial match) to inspect.' },
  }, ['name']),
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
  def('web_search', 'Search the public internet using built-in headless search and return top result titles, URLs, and snippets.', {
    query: { type: 'string', description: 'Search query string.' },
    limit: { type: 'number', description: 'Maximum results to return (1-15, default 8).' },
  }, ['query']),
  def('web_browse', 'Fetch and extract readable text + links from a public http(s) webpage using built-in headless Chrome (with fetch fallback).', {
    url: { type: 'string', description: 'Public http:// or https:// URL to browse.' },
    useHeadless: { type: 'boolean', description: 'Use headless Chrome/Edge DOM rendering when available (default true).' },
    maxChars: { type: 'number', description: 'Maximum extracted text characters (1000-20000, default 12000).' },
  }, ['url']),
];

const withTargetDir = (props: Record<string, unknown>): Record<string, unknown> => ({ ...props, ...TARGET_DIR_PROP });

export const PROJECT_TOOLS: NormalizedToolDefinition[] = [
  def('read_file', 'Read a workspace file by relative path with line numbers and bounded output.', FS_TOOL_PROPS.read_file, ['filePath']),
  def('list_files', 'List workspace files respecting .gitignore and workspace folder scope.', FS_TOOL_PROPS.list_files),
  def('search_files', 'Search text or regex across workspace files respecting .gitignore.', FS_TOOL_PROPS.search_files, ['query']),
  def('write_file', 'Create a new workspace file or overwrite an existing file with full text content (pre-edit snapshot saved automatically).', FS_TOOL_PROPS.write_file, ['filePath', 'content']),
  def('edit_file', 'Edit an existing workspace file via targeted oldText/newText replacement, or write full content (pre-edit snapshot saved automatically).', FS_TOOL_PROPS.edit_file, ['filePath']),
  def('multi_edit', 'Apply multiple sequential oldText/newText edits atomically to a single file (pre-edit snapshot saved automatically).', FS_TOOL_PROPS.multi_edit, ['filePath', 'edits']),
  def('move_file', 'Move or rename a file within the workspace (pre-edit snapshots saved for source and destination).', FS_TOOL_PROPS.move_file, ['sourcePath', 'destinationPath']),
  def('delete_file', 'Delete a workspace file with a pre-edit rollback snapshot.', FS_TOOL_PROPS.delete_file, ['filePath']),
  def('run_shell', 'Run a shell command via the Tier-4 AST sandbox.', FS_TOOL_PROPS.run_shell, ['command']),
  ...COMMON_UTILITY_TOOLS('Search project and global .ag-memory-mcp memory.'),
  ...PROJECT_TASK_TOOLS,
  ...PROJECT_EXTRA_TOOLS,
  ...SWARM_COORDINATOR_TOOLS,
];

export const IMPROMPTU_TOOLS: NormalizedToolDefinition[] = [
  def('read_file', 'Read a file from the approved Impromptu folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.read_file), ['filePath']),
  def('list_files', 'List files in the approved Impromptu folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.list_files)),
  def('search_files', 'Search text or regex across files in the approved Impromptu folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.search_files), ['query']),
  def('write_file', 'Create or overwrite a file in the approved Impromptu folder (requires explicit user approval; defaults to Matrix temp folder).', withTargetDir(FS_TOOL_PROPS.write_file), ['filePath', 'content']),
  def('edit_file', 'Edit or create a file in the approved Impromptu folder (requires explicit user approval; defaults to Matrix temp folder).', withTargetDir(FS_TOOL_PROPS.edit_file), ['filePath']),
  def('multi_edit', 'Apply multiple sequential oldText/newText edits atomically in the approved Impromptu folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.multi_edit), ['filePath', 'edits']),
  def('move_file', 'Move or rename a file in the approved Impromptu folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.move_file), ['sourcePath', 'destinationPath']),
  def('delete_file', 'Delete a file in the approved Impromptu folder (requires user approval).', withTargetDir(FS_TOOL_PROPS.delete_file), ['filePath']),
  def('run_shell', 'Execute a command via the Tier-4 AST sandbox in the approved Impromptu folder (requires explicit user approval).', withTargetDir(FS_TOOL_PROPS.run_shell), ['command']),
  ...COMMON_UTILITY_TOOLS('Search global .ag-memory-mcp memory.'),
  ...IMPROMPTU_TASK_TOOLS,
];

const BUILTIN_MEMORY_TOOLS = new Set([
  'search_memory', 'save_project_memory', 'get_file_memories', 'check_dead_ends', 'record_dead_end',
]);

/** Returns the tool catalog permitted for `'project'` or `'impromptu'` execution. */
export function getModeToolDefinitions(mode: 'project' | 'impromptu', opts?: { includeBuiltinMemory?: boolean }): NormalizedToolDefinition[] {
  const base = mode === 'impromptu' ? IMPROMPTU_TOOLS : PROJECT_TOOLS;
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
