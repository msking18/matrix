/**
 * @fileoverview Shared TypeScript contracts for Matrix's dual `.ag-memory-mcp` bridge,
 * direct SQLite WAL reader, and MCP transport interface (`docs/04`, ADR D5 & D12).
 */

/** Category classification for `.ag-memory-mcp` project memory nodes. */
export type AgMemoryCategory =
  | 'architecture'
  | 'decision'
  | 'session'
  | 'dead_end'
  | 'note'
  | 'pattern';

/** Normalized `.ag-memory-mcp` memory node retrieved via SQLite WAL or MCP. */
export interface AgMemoryNode {
  /** Unique memory node identifier. */
  id: string;
  /** Optional canonical slug (e.g., `tech-stack`, `project-structure`). */
  slug?: string;
  /** Memory node classification. */
  category: AgMemoryCategory;
  /** Concise human-readable title. */
  title: string;
  /** Markdown summary of the architectural invariant, decision, or session log. */
  summary: string;
  /** Searchable topic tags. */
  tags: string[];
  /** Workspace-relative file paths anchored to this memory node. */
  files: string[];
  /** ISO-8601 timestamp of the last update. */
  updatedAt: string;
}

/** Anti-loop dead-end record preventing repeated failed fixes or rejected designs. */
export interface AgDeadEndRecord {
  /** Unique dead-end record identifier. */
  id: string;
  /** Exact error message, test failure, or symptom pattern. */
  errorPattern: string;
  /** Approach that was attempted and failed. */
  attemptedSolution: string;
  /** Root cause explaining why the attempt failed. */
  rootCause: string;
  /** Workspace-relative paths associated with the dead-end. */
  files: string[];
  /** Dead-end taxonomy kind. */
  kind: 'error_loop' | 'architectural';
  /** Invariants or preconditions forbidding the failed approach. */
  constraints: string[];
  /** Current lifecycle status of the dead-end record. */
  status: 'ACTIVE' | 'REOPENED';
  /** ISO-8601 creation timestamp. */
  createdAt: string;
}

/** Compact session timeline summary hydrated at workspace startup. */
export interface AgSessionTimelineEntry {
  /** Session memory node identifier. */
  id: string;
  /** Session log title. */
  title: string;
  /** Concise summary of changes made during the session. */
  summary: string;
  /** Workspace-relative paths touched during the session. */
  files: string[];
  /** ISO-8601 timestamp when the session log was recorded. */
  createdAt: string;
}

/** Zero-turn workspace hydration snapshot read directly from `.ag-memory-mcp`. */
export interface HydratedWorkspaceMemory {
  /** Absolute path of the hydrated workspace root. */
  projectPath: string;
  /** True when at least one foundational architecture node exists. */
  initialized: boolean;
  /** Hydrated `architecture` nodes (`tech-stack`, `project-structure`, `build-run`, etc.). */
  architectureNodes: AgMemoryNode[];
  /** Top 5 most recent `session` timeline entries. */
  recentSessions: AgSessionTimelineEntry[];
  /** Count of currently `ACTIVE` anti-loop dead-end records. */
  activeDeadEndsCount: number;
}

/** Abstract transport used by `AgMemoryMcpClient` to invoke `.ag-memory-mcp` tools. */
export interface McpMemoryTransport {
  /** Invokes a named `.ag-memory-mcp` JSON-RPC tool with normalized arguments. */
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}
