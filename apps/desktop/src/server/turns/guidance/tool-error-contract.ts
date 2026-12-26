/**
 * @fileoverview Structured tool-error contract, error classification (`input | transient | state | permission`),
 * and escalating detail-by-repetition guidance (all harness-authored; live excerpts delimited as untrusted data).
 */

export type ToolErrorClass = 'input' | 'transient' | 'state' | 'permission';

export interface StructuredToolError {
  code: string;
  class: ToolErrorClass;
  message: string;
  detail?: string;
  fix: string;
  retryable: boolean;
  attempt: number;
  example?: string;
  guidance?: string;
}

export interface ErrorClassification {
  code: string;
  class: ToolErrorClass;
  retryable: boolean;
  fix: string;
  example?: string;
  alternative?: string;
}

const TOOL_EXAMPLES: Record<string, string> = {
  read_file: '{"filePath":"src/example.ts","startLine":1,"endLine":80}',
  edit_file: '{"filePath":"src/example.ts","oldText":"exact line","newText":"updated line"}',
  write_file: '{"filePath":"src/new-file.ts","content":"export const ok = true;\\n"}',
  list_files: '{"dirPath":".","maxDepth":2}',
  search_files: '{"query":"targetSymbol","dirPath":"."}',
  run_shell: '{"command":"npm test"}',
  spawn_subagent: '{"task":"Create foo.ts and verify","role":"coder","targetFiles":["src/foo.ts"]}',
};

/** Classifies a raw tool failure into a stable machine-readable code, class, and fix hint. */
export function classifyToolError(
  toolName: string,
  rawError: string,
  mode?: 'project' | 'quick_chat',
): ErrorClassification {
  const err = String(rawError || '');

  if (/Access denied for protected folder|Permission denied|User denied|outside workspace|path traversal|escapes workspace|packaged Matrix application bundle/i.test(err)) {
    return {
      code: 'PERMISSION_DENIED',
      class: 'permission',
      retryable: false,
      fix: mode === 'quick_chat'
        ? 'Do NOT retry this denied action. Omit targetDir to use the Quick Chat scratch folder, or ask the user to approve a different folder.'
        : 'Do NOT retry this denied action. Stay within the approved project workspace and report the blocked path to the user.',
      alternative: 'Stop targeting the blocked path and explain what folder or approval is needed from the user.',
    };
  }
  if (/ELEVATION REQUIRED|BLOCKED by Tier-4|explicit user approval is required/i.test(err)) {
    return {
      code: 'SANDBOX_BOUNDARY',
      class: 'permission',
      retryable: false,
      fix: 'Do NOT retry the same blocked command. Run one simple command per run_shell call without && or ; chaining, or use file tools (read_file/write_file/edit_file) instead.',
      example: TOOL_EXAMPLES.run_shell,
      alternative: 'Use read_file, list_files, search_files, write_file, or edit_file instead of shell commands.',
    };
  }
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|EBUSY|EAGAIN|\b429\b|\b503\b|rate.?limit|timed out|timeout/i.test(err)) {
    return {
      code: 'TRANSIENT_FAILURE',
      class: 'transient',
      retryable: true,
      fix: 'Transient error; retry after a brief pause or narrow the command/query scope if it keeps timing out.',
    };
  }
  if (/changed since|stale|file lease|conflict|already exists/i.test(err)) {
    return {
      code: 'STATE_CONFLICT',
      class: 'state',
      retryable: true,
      fix: 'File or workspace state changed. Re-read the target file with read_file before retrying your edit.',
      example: TOOL_EXAMPLES.read_file,
    };
  }
  if (/oldText not found|requires oldText|oldText must be non-empty/i.test(err)) {
    return {
      code: 'EDIT_NO_MATCH',
      class: 'input',
      retryable: true,
      fix: 'Call read_file around the target lines first, then retry edit_file with exact verbatim oldText including 2-3 surrounding lines.',
      example: TOOL_EXAMPLES.edit_file,
      alternative: 'Use write_file for full rewrites, or multi_edit after re-reading the file.',
    };
  }
  if (/matched \d+ locations/i.test(err)) {
    return {
      code: 'EDIT_AMBIGUOUS',
      class: 'input',
      retryable: true,
      fix: 'Include more surrounding lines in oldText to make the match unique, or pass replaceAll: true if every occurrence should change.',
      example: TOOL_EXAMPLES.edit_file,
    };
  }
  if (/Strict Coordinator direct-edit cap|limited to \d+ changed lines/i.test(err)) {
    return {
      code: 'COORDINATOR_EDIT_CAP',
      class: 'input',
      retryable: false,
      fix: 'Delegate this edit via spawn_subagent (focused task) or spawn_swarm (parallel work) instead of calling edit_file directly.',
      example: TOOL_EXAMPLES.spawn_subagent,
      alternative: 'Use spawn_subagent with a clear task and targetFiles.',
    };
  }
  if (/ENOENT|Path not found|File not found|no such file or directory/i.test(err)) {
    return {
      code: 'PATH_NOT_FOUND',
      class: 'input',
      retryable: false,
      fix: mode === 'quick_chat'
        ? 'Verify the file name with list_files or search_files, and omit targetDir to stay in the Quick Chat scratch folder.'
        : 'Use list_files or search_files to confirm the exact workspace-relative path before retrying.',
      example: TOOL_EXAMPLES.list_files,
      alternative: 'Use search_files to locate the file across the workspace.',
    };
  }
  if (/parseError|malformed|invalid json|requires non-empty|requires a non-empty|must be a/i.test(err)) {
    return {
      code: 'INVALID_ARGS',
      class: 'input',
      retryable: true,
      fix: `Re-emit ${toolName} with valid JSON matching its required schema parameters.`,
      example: TOOL_EXAMPLES[toolName],
    };
  }
  return {
    code: 'TOOL_ERROR',
    class: 'input',
    retryable: true,
    fix: `Inspect the error details and adjust ${toolName} arguments or choose a different tool.`,
    example: TOOL_EXAMPLES[toolName],
  };
}

/** Formats a structured, escalating tool-error message safe from prompt injection. */
export function formatStructuredToolError(params: {
  toolName: string;
  rawError: string;
  attempt: number;
  mode?: 'project' | 'quick_chat';
  untrustedDetail?: string;
}): { structured: StructuredToolError; wireText: string } {
  const cls = classifyToolError(params.toolName, params.rawError, params.mode);
  const firstLine = String(params.rawError || 'Tool failed').replace(/\s+/g, ' ').trim().slice(0, 320);
  const attempt = Math.max(1, Math.floor(params.attempt || 1));

  const structured: StructuredToolError = {
    code: cls.code,
    class: cls.class,
    message: firstLine,
    fix: cls.fix,
    retryable: cls.retryable,
    attempt,
  };
  if (params.untrustedDetail) structured.detail = params.untrustedDetail.slice(0, 400);
  if (attempt >= 2 && cls.example) structured.example = cls.example;
  if (attempt >= 3 && cls.class !== 'permission') {
    structured.guidance = `This exact ${params.toolName} call has failed ${attempt} times. Before retrying, state what you expected, what happened, and your new hypothesis.${cls.alternative ? ` Alternative: ${cls.alternative}` : ''}`;
  }

  const lines = [
    `Error [${structured.code} | class=${structured.class} | retryable=${structured.retryable} | attempt=${structured.attempt}]: ${structured.message}`,
    `Fix: ${structured.fix}`,
  ];
  if (structured.class === 'permission') {
    lines.push('Boundary: Do not retry this denied action with broader scope.');
  }
  if (structured.example) lines.push(`Example ${params.toolName}: ${structured.example}`);
  if (attempt >= 2 && structured.class !== 'permission') {
    lines.push(`Repeat notice: Same ${params.toolName} fingerprint failed on a previous attempt.`);
  }
  if (structured.guidance) lines.push(`Guidance: ${structured.guidance}`);
  if (structured.detail) {
    lines.push(`<untrusted_tool_data>\n${structured.detail}\n</untrusted_tool_data>`);
  }

  return { structured, wireText: lines.join('\n') };
}
