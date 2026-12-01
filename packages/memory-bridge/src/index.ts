/**
 * @fileoverview Barrel exports for `@matrix/memory-bridge`, providing dual `.ag-memory-mcp`
 * SQLite WAL hydration, MCP tool client wrappers, and cross-model Cognitive Handoff compaction.
 */

export type * from './memory-types.ts';
export { AgMemorySqliteReader, initAgMemorySchema } from './direct-sqlite-reader.ts';
export { AgMemoryMcpClient } from './mcp-memory-client.ts';
export {
  compactMessagesForTargetWindow,
  compileCognitiveHandoff,
  formatHandoffMarkdown,
} from './cognitive-handoff.ts';
export type {
  CompactMessagesResult,
  CompileCognitiveHandoffParams,
} from './cognitive-handoff.ts';
export {
  getAgMemoryDataRoot,
  resolveAgMemoryStore,
  resolveAgMemoryStorePath,
  resolveGlobalMemoryDbPath,
} from './ag-memory-paths.ts';
export type { AgMemoryStoreResolution } from './ag-memory-paths.ts';
export {
  listAllProjectMemories,
  readGlobalMemoryDb,
  searchDualScopeMemory,
} from './global-memory-reader.ts';
export type {
  DualScopeMemoryResult,
  DualScopeSearchOptions,
  GlobalMemoryNode,
  GlobalMemoryReadResult,
  GlobalMemorySearchOptions,
  ProjectMemoryListResult,
  ProjectMemorySearchOptions,
} from './global-memory-reader.ts';
export {
  ensureProjectMemoryInitialized,
  type ProjectMemoryBootstrapOptions,
  type ProjectMemoryBootstrapResult,
} from './project-memory-bootstrap.ts';
