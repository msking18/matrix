/**
 * @fileoverview Typed Path A client wrapping `.ag-memory-mcp` v3.1 MCP tool calls
 * over an injected `McpMemoryTransport` (`docs/04`, ADR D5).
 */

import type { McpMemoryTransport } from './memory-types.ts';

/**
 * Typed client for invoking `.ag-memory-mcp` tools during agent execution turns.
 */
export class AgMemoryMcpClient {
  private readonly transport: McpMemoryTransport;

  /**
   * Creates an `AgMemoryMcpClient` backed by the provided MCP tool transport.
   *
   * @param transport Transport responsible for dispatching `.ag-memory-mcp` tool calls.
   */
  constructor(transport: McpMemoryTransport) {
    this.transport = transport;
  }

  /**
   * Checks initialization status, core architecture index, and recent timeline for a project.
   *
   * @param projectPath Absolute path to the workspace root.
   */
  async checkMemoryStatus(projectPath: string): Promise<unknown> {
    return this.transport.callTool('check_memory_status', { project_path: projectPath });
  }

  /**
   * Persists one or more project memory nodes via `save_project_memory`.
   *
   * @param params Tool payload containing `project_path` and node fields or `entries`.
   */
  async saveProjectMemory(params: Record<string, unknown>): Promise<unknown> {
    return this.transport.callTool('save_project_memory', params);
  }

  /**
   * Performs FTS5-ranked search across project memory nodes and dead-ends.
   *
   * @param projectPath Absolute path to the workspace root.
   * @param query Search keywords or error message.
   */
  async searchProjectMemory(projectPath: string, query: string): Promise<unknown> {
    return this.transport.callTool('search_project_memory', {
      project_path: projectPath,
      query,
    });
  }

  /**
   * Retrieves architectural invariants and dead-ends anchored to specific files.
   *
   * @param projectPath Absolute path to the workspace root.
   * @param filePaths Workspace-relative or absolute paths about to be edited.
   */
  async getFileMemories(projectPath: string, filePaths: string[]): Promise<unknown> {
    return this.transport.callTool('get_file_memories', {
      project_path: projectPath,
      file_paths: filePaths,
    });
  }

  /**
   * Records a failed fix or rejected architectural approach in the dead-end registry.
   *
   * @param params Tool payload matching the `record_dead_end` schema.
   */
  async recordDeadEnd(params: Record<string, unknown>): Promise<unknown> {
    return this.transport.callTool('record_dead_end', params);
  }

  /**
   * Queries active anti-loop dead-ends by error pattern or keyword before retrying a fix.
   *
   * @param projectPath Absolute path to the workspace root.
   * @param query Error message, symptom, or keyword to match.
   */
  async checkDeadEnds(projectPath: string, query: string): Promise<unknown> {
    return this.transport.callTool('check_dead_ends', {
      project_path: projectPath,
      query,
    });
  }

  /**
   * Searches cross-project patterns and framework quirks in `~/.ag-memory-mcp/global.db`.
   *
   * @param query Keywords, library names, or error patterns.
   */
  async searchGlobalKnowledge(query: string): Promise<unknown> {
    return this.transport.callTool('search_global_knowledge', { query });
  }

  /**
   * Saves a reusable cross-project insight into `~/.ag-memory-mcp/global.db`.
   *
   * @param params Tool payload matching the `save_global_knowledge` schema.
   */
  async saveGlobalKnowledge(params: Record<string, unknown>): Promise<unknown> {
    return this.transport.callTool('save_global_knowledge', params);
  }
}
