/**
 * @fileoverview Reusable JSON Schema parameter builders for mode-scoped agent tools.
 * Every parameter carries a concise description and every schema explicitly sets `required`.
 */
import type { NormalizedToolDefinition } from '../../../../../packages/shared-types/src/index.ts';

export const VALID_MEMORY_CATEGORIES = new Set([
  'architecture', 'decision', 'session', 'note', 'dead_end', 'pattern', 'all',
]);

export const MEMORY_WRITE_CATEGORIES = ['architecture', 'decision', 'session', 'note', 'pattern'] as const;
export const THINKING_LEVELS = ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export const TARGET_DIR_PROP = {
  targetDir: {
    type: 'string',
    description: 'Optional exact folder path if user specified one; defaults to Matrix temp folder.',
  },
} as const;

/** Builds a normalized tool definition with explicit `required` array (including `[]`). */
export function def(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): NormalizedToolDefinition {
  return { name, description, parametersSchema: { type: 'object', properties, required } };
}

/** Shared file, search, and shell tool property schemas reused across Project and Impromptu modes. */
export const FS_TOOL_PROPS = {
  read_file: {
    filePath: { type: 'string', description: 'Workspace-relative file path to read.' },
    startLine: { type: 'number', description: '1-based starting line number (default 1).' },
    endLine: { type: 'number', description: '1-based inclusive ending line number (default startLine + 249).' },
  },
  list_files: {
    dirPath: { type: 'string', description: 'Workspace-relative directory path to list (default ".").' },
    limit: { type: 'number', description: 'Maximum entries to return (1-500, default 200).' },
    maxDepth: { type: 'number', description: 'Optional maximum recursion depth (1 = direct children only).' },
    includeDirs: { type: 'boolean', description: 'Include directory paths (suffixed with "/") alongside files.' },
    glob: { type: 'string', description: 'Optional wildcard filter supporting "*" and "?" (e.g. "*.ts").' },
  },
  search_files: {
    query: { type: 'string', description: 'Literal text or regular expression pattern to search for.' },
    dirPath: { type: 'string', description: 'Workspace-relative directory to search within (default ".").' },
    isRegex: { type: 'boolean', description: 'Interpret query as a regular expression (default false).' },
    fileGlob: { type: 'string', description: 'Optional file glob filter limiting searched files (e.g. "*.ts").' },
    contextLines: { type: 'number', description: 'Surrounding context lines per match (0-3, default 0).' },
  },
  write_file: {
    filePath: { type: 'string', description: 'Workspace-relative file path to create or overwrite.' },
    content: { type: 'string', description: 'Full UTF-8 text content to write.' },
  },
  edit_file: {
    filePath: { type: 'string', description: 'Workspace-relative file path to edit or create.' },
    oldText: { type: 'string', description: 'Exact existing text to replace (preferred over content for targeted edits).' },
    newText: { type: 'string', description: 'Replacement text substituted for oldText.' },
    replaceAll: { type: 'boolean', description: 'Replace every occurrence of oldText instead of requiring a unique match.' },
    content: { type: 'string', description: 'Full file content for creating or replacing the entire file (omit when using oldText/newText).' },
  },
  multi_edit: {
    filePath: { type: 'string', description: 'Workspace-relative file path to edit atomically.' },
    edits: {
      type: 'array',
      description: 'Sequential find-and-replace edits validated and applied in memory before writing.',
      items: {
        type: 'object',
        properties: {
          oldText: { type: 'string', description: 'Exact existing text to replace.' },
          newText: { type: 'string', description: 'Replacement text.' },
          replaceAll: { type: 'boolean', description: 'Replace all occurrences instead of requiring a unique match.' },
        },
        required: ['oldText', 'newText'],
      },
    },
  },
  move_file: {
    sourcePath: { type: 'string', description: 'Existing workspace-relative source file path.' },
    destinationPath: { type: 'string', description: 'Target workspace-relative destination file path.' },
    overwrite: { type: 'boolean', description: 'Allow overwriting an existing destination file (default false).' },
  },
  delete_file: {
    filePath: { type: 'string', description: 'Workspace-relative file path to delete.' },
  },
  run_shell: {
    command: { type: 'string', description: 'Shell command string to execute.' },
    timeoutMs: { type: 'number', description: 'Optional command timeout in milliseconds.' },
  },
} as const;

/** Static lazy MCP meta-tools (keeps tool schema list compact and prefix-cache-stable). */
export const MCP_META_TOOLS: NormalizedToolDefinition[] = [
  def('inspect_mcp_tool', 'Inspect full pinned description, inputSchema, annotations, and enabled status for a specific MCP tool.', {
    serverId: { type: 'string', description: 'Configured MCP server ID (from list_capabilities or @mcp mention).' },
    toolName: { type: 'string', description: 'Exact MCP tool name on the target server.' },
  }, ['serverId', 'toolName']),
  def('call_mcp_tool', 'Execute an enabled MCP tool after inspecting its schema (SHA-256 verified, approval-gated, DLP-scrubbed).', {
    serverId: { type: 'string', description: 'Configured MCP server ID.' },
    toolName: { type: 'string', description: 'Exact enabled MCP tool name to invoke.' },
    arguments: { type: 'object', description: 'Optional JSON arguments object matching the tool inputSchema.' },
  }, ['serverId', 'toolName']),
  def('read_mcp_resource', 'Read a resource URI exposed by an enabled MCP server (DLP-scrubbed, output-capped).', {
    serverId: { type: 'string', description: 'Configured MCP server ID.' },
    uri: { type: 'string', description: 'MCP resource URI to read.' },
  }, ['serverId', 'uri']),
  def('get_mcp_prompt', 'Fetch a named prompt template exposed by an enabled MCP server with optional string arguments (DLP-scrubbed).', {
    serverId: { type: 'string', description: 'Configured MCP server ID.' },
    name: { type: 'string', description: 'Exact MCP prompt name exposed by the server.' },
    arguments: { type: 'object', description: 'Optional key-value string arguments for the MCP prompt.' },
  }, ['serverId', 'name']),
];

/** Shared background command tool definitions (available in both project and approval-gated impromptu modes). */
export const BACKGROUND_COMMAND_TOOLS: NormalizedToolDefinition[] = [
  def('start_background_command', 'Start a long-running shell command in the background and return its taskId.', {
    command: { type: 'string', description: 'Shell command string to run in the background.' },
  }, ['command']),
  def('check_background_task', 'Inspect a background task status/output tail, or list tracked tasks if taskId is omitted.', {
    taskId: { type: 'string', description: 'Optional background task ID; omit to list tracked tasks.' },
    tailChars: { type: 'number', description: 'Optional max trailing output characters to return (default 4000).' },
  }),
  def('kill_background_task', 'Terminate a running background task by taskId.', {
    taskId: { type: 'string', description: 'Running background task ID to kill.' },
  }, ['taskId']),
];

/** Shared project-only background task, memory, and sub-agent tool definitions. */
export const PROJECT_EXTRA_TOOLS: NormalizedToolDefinition[] = [
  ...BACKGROUND_COMMAND_TOOLS,
  def('save_project_memory', 'Save or update a project memory node in .ag-memory-mcp SQLite storage.', {
    title: { type: 'string', description: 'Short descriptive title for the memory node.' },
    summary: { type: 'string', description: 'Concise architectural decision, pattern, or session summary.' },
    category: { type: 'string', enum: [...MEMORY_WRITE_CATEGORIES], description: 'Memory category (default "note").' },
    slug: { type: 'string', description: 'Optional canonical slug to upsert an existing node.' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Optional keyword tags for search.' },
    files: { type: 'array', items: { type: 'string' }, description: 'Optional workspace-relative file paths anchored to this memory.' },
  }, ['title', 'summary']),
  def('get_file_memories', 'Look up project memory nodes and active dead-ends anchored to workspace file paths.', {
    filePaths: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative file paths to inspect.' },
  }, ['filePaths']),
  def('check_dead_ends', 'Query active anti-loop dead-ends by error query or workspace file path.', {
    query: { type: 'string', description: 'Optional error pattern or keyword to match.' },
    filePath: { type: 'string', description: 'Optional workspace-relative file path to filter dead-ends.' },
  }),
  def('record_dead_end', 'Record a failed fix or architectural constraint as an active anti-loop dead-end.', {
    errorPattern: { type: 'string', description: 'Exact compiler error, test failure, or symptom.' },
    attemptedSolution: { type: 'string', description: 'Approach that was attempted and failed.' },
    rootCause: { type: 'string', description: 'Root cause explaining why the approach failed.' },
    files: { type: 'array', items: { type: 'string' }, description: 'Optional workspace-relative file paths involved.' },
    kind: { type: 'string', enum: ['error_loop', 'architectural'], description: 'Dead-end kind (default "error_loop").' },
  }, ['errorPattern', 'attemptedSolution', 'rootCause']),
  def('spawn_subagent', 'Delegate a focused sub-task to a bounded child agent.', {
    task: { type: 'string', description: 'Clear, self-contained task description for the child agent.' },
    role: { type: 'string', enum: ['subagent', 'planner', 'coder', 'reviewer'], description: 'Role specialization for the child agent.' },
    targetFiles: { type: 'array', items: { type: 'string' }, description: 'Optional workspace-relative files to focus on.' },
    thinkingLevel: { type: 'string', enum: [...THINKING_LEVELS], description: 'Reasoning depth override for the child agent.' },
    background: { type: 'boolean', description: 'Run in background and return handle immediately; default false awaits completion.' },
    isolation: { type: 'string', enum: ['shared', 'worktree'], description: 'Workspace isolation mode ("shared" default, or "worktree" for isolated Git branch).' },
    budgetUsd: { type: 'number', description: 'Optional USD spend cap for this sub-agent (clamped to user ceiling).' },
    budgetTokens: { type: 'number', description: 'Optional total token cap for this sub-agent (clamped to user ceiling).' },
    maxSteps: { type: 'number', description: 'Optional maximum autonomous steps (clamped to user ceiling).' },
  }, ['task']),
  def('set_subagent_budget', 'Set or update a token, USD, or step sub-budget on a running sub-agent or swarm (strictly clamped to user ceiling).', {
    targetType: { type: 'string', enum: ['subagent', 'swarm'], description: 'Target delegation kind ("subagent" or "swarm").' },
    targetId: { type: 'string', description: 'ID of the sub-agent or swarm to update.' },
    budgetUsd: { type: 'number', description: 'Optional USD spend cap (clamped to remaining user ceiling).' },
    budgetTokens: { type: 'number', description: 'Optional token cap (clamped to remaining user ceiling).' },
    maxSteps: { type: 'number', description: 'Optional step cap for sub-agents (clamped to user ceiling).' },
  }, ['targetType', 'targetId']),
  def('check_subagent', 'Check status, edited files, and summary of a specific sub-agent or all sub-agents.', {
    subagentId: { type: 'string', description: 'Optional sub-agent ID to inspect; omit to list all.' },
  }),
  def('cancel_subagent', 'Cancel a running sub-agent and optionally revert its workspace edits.', {
    subagentId: { type: 'string', description: 'ID of the running sub-agent to cancel.' },
    revert: { type: 'boolean', description: 'Also revert workspace edits made by this sub-agent (default false).' },
  }, ['subagentId']),
  def('revert_subagent', 'Roll back only the file changes made by a specific sub-agent checkpoint.', {
    subagentId: { type: 'string', description: 'ID of the sub-agent whose checkpoint should be reverted.' },
  }, ['subagentId']),
  def('read_parent_context', 'Read verbatim messages from a linked upstream DAG conversation (e.g., parent branch or imported thread) when the compact handoff digest is insufficient. Do NOT use for workspace architecture, file invariants, or dead-ends — use search_memory, get_file_memories, or check_dead_ends instead.', {
    sourceNodeId: { type: 'string', description: 'Upstream conversation node ID from the handoff digest.' },
    limitTurns: { type: 'number', description: 'Number of recent substantive turns to read (1-12, default 6).' },
    turnIndex: { type: 'number', description: 'Optional 1-based turn index to read a single long turn with charOffset pagination.' },
    charOffset: { type: 'number', description: 'Optional 0-based character offset when paginating a long turn.' },
  }, ['sourceNodeId']),
];

/** Quick Chat (Impromptu) `spawn_subagent`: shared-tree only (no Git/worktree isolation), supports foreground or background. */
export const IMPROMPTU_SPAWN_SUBAGENT_TOOL: NormalizedToolDefinition = def('spawn_subagent', 'Delegate a focused sub-task to a bounded child agent working in the same approved folder.', {
  task: { type: 'string', description: 'Clear, self-contained task description for the child agent.' },
  role: { type: 'string', enum: ['subagent', 'planner', 'coder', 'reviewer'], description: 'Role specialization for the child agent.' },
  targetFiles: { type: 'array', items: { type: 'string' }, description: 'Optional files (relative to the approved folder) to focus on.' },
  thinkingLevel: { type: 'string', enum: [...THINKING_LEVELS], description: 'Reasoning depth override for the child agent.' },
  background: { type: 'boolean', description: 'Run in background and return handle immediately; default false awaits completion.' },
  budgetUsd: { type: 'number', description: 'Optional USD spend cap for this sub-agent (clamped to user ceiling).' },
  budgetTokens: { type: 'number', description: 'Optional total token cap for this sub-agent (clamped to user ceiling).' },
  maxSteps: { type: 'number', description: 'Optional maximum autonomous steps (clamped to user ceiling).' },
}, ['task']);

/** Quick Chat (Impromptu) sub-agent control tools matching project schemas (`revert_subagent` remains project-only). */
export const IMPROMPTU_SUBAGENT_CONTROL_TOOLS: NormalizedToolDefinition[] = [
  def('check_subagent', 'Check status, edited files, and summary of a specific sub-agent or all sub-agents.', {
    subagentId: { type: 'string', description: 'Optional sub-agent ID to inspect; omit to list all.' },
  }),
  def('cancel_subagent', 'Cancel a running sub-agent.', {
    subagentId: { type: 'string', description: 'ID of the running sub-agent to cancel.' },
  }, ['subagentId']),
  def('set_subagent_budget', 'Set or update a token, USD, or step sub-budget on a running sub-agent (strictly clamped to user ceiling).', {
    targetType: { type: 'string', enum: ['subagent', 'swarm'], description: 'Target delegation kind ("subagent" or "swarm").' },
    targetId: { type: 'string', description: 'ID of the sub-agent to update.' },
    budgetUsd: { type: 'number', description: 'Optional USD spend cap (clamped to remaining user ceiling).' },
    budgetTokens: { type: 'number', description: 'Optional token cap (clamped to remaining user ceiling).' },
    maxSteps: { type: 'number', description: 'Optional step cap (clamped to user ceiling).' },
  }, ['targetType', 'targetId']),
];

/** Structured post-edit diagnostics and argv-safe Git helper tools (project mode). */
export const DIAGNOSTICS_AND_GIT_TOOLS: NormalizedToolDefinition[] = [
  def('get_diagnostics', 'Run fast syntax checks (JSON/JS/TS/Python) and optional local tsc --noEmit typecheck on workspace files.', {
    filePaths: { type: 'array', items: { type: 'string' }, description: 'Optional workspace-relative file paths to check and filter diagnostics to.' },
    includeTypecheck: { type: 'boolean', description: 'Run local tsc --noEmit when tsconfig.json and local tsc exist (default true).' },
    maxItems: { type: 'number', description: 'Maximum diagnostics returned (1-200, default 50).' },
  }),
  def('git_status', 'Return structured Git status (branch, ahead/behind, staged, unstaged, untracked, conflicted).', {}),
  def('git_diff', 'Return structured Git numstat summary and bounded unified diff.', {
    filePath: { type: 'string', description: 'Optional workspace-relative file path to diff.' },
    staged: { type: 'boolean', description: 'Show staged (--cached) diff instead of working tree.' },
    baseRef: { type: 'string', description: 'Optional base Git ref (branch, tag, or commit) to diff against.' },
    statOnly: { type: 'boolean', description: 'Return only file stats without unified diff text.' },
    maxChars: { type: 'number', description: 'Maximum diff characters returned (500-48000, default 16000).' },
  }),
  def('git_commit', 'Stage specified files (optional) and create a Git commit. Blocks sensitive files (.env, .pem, .key) and never uses --no-verify.', {
    message: { type: 'string', description: 'Commit message.' },
    files: { type: 'array', items: { type: 'string' }, description: 'Optional explicit workspace-relative files to stage before committing.' },
    stageAll: { type: 'boolean', description: 'Stage all changes (git add -A) when files is omitted.' },
  }, ['message']),
];
