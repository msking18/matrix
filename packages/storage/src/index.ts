/**
 * @fileoverview Public barrel exports for `@matrix/storage` SQLite connection,
 * schema initialization, and persistence repositories.
 */

export { MatrixDatabase } from './connection.ts';
export { applyMigrations } from './schema-ddl.ts';
export {
  ApiKeysRepository,
  type DiscoveredModelFilter,
  type DiscoveredModelWithPrefs,
  type ModelPreferenceUpdate,
  type ModelThinkingPreference,
  type RemoteKeySyncUpdate,
} from './repositories/api-keys.repo.ts';
export {
  UsageLedgerRepository,
  type KeyPeriodTotals,
  type ModelEfficiencyRollup,
  type ProjectConversationTotal,
} from './repositories/usage-ledger.repo.ts';
export {
  DagRepository,
  type WorkspaceGraphSnapshot,
  type NodeStatusUpdates,
} from './repositories/dag.repo.ts';
export {
  DagLifecycleRepository,
  type ArchivedDagItems,
  type NodeArchiveResult,
  type NodeDeleteResult,
} from './repositories/dag-lifecycle.repo.ts';
export {
  ProvenanceRepository,
  type ModelAttributionSummary,
  type TurnSpanMetadataPatch,
} from './repositories/provenance.repo.ts';
export {
  TurnsRepository,
  type AppendTurnEventInput,
  type CreateTurnInput,
  type PersistedNodeTurn,
  type PersistedTurnEvent,
  type TurnAttachmentMeta,
  type TurnEventKind,
  type UpdateTurnOutcomeInput,
} from './repositories/turns.repo.ts';
export {
  deleteTurnsFromIndex,
  getNodeTurnById,
  listTurnsFromIndex,
  markProvenanceRevertedByTurnIds,
  type RevertableTurnRecord,
  type TurnRevertSummary,
} from './repositories/turns-revert.helper.ts';
export { WorkspaceTasksRepository } from './repositories/workspace-tasks.repo.ts';
export {
  computeTaskReadiness,
  detectDependencyCycle,
  remapClonedTasks,
  TERMINAL_TASK_STATUSES,
  type CreateTaskInput,
  type ListTasksFilter,
  type SetTaskItemInput,
  type TaskOwnerKind,
  type TaskPatchInput,
  type TaskStatus,
  type WorkspaceTaskRecord,
} from './repositories/workspace-tasks-graph.helper.ts';
export { SwarmRepository } from './repositories/swarm.repo.ts';
export {
  type AgentArtifactKind,
  type AgentArtifactRecord,
  type AgentMessageKind,
  type AgentMessageRecord,
  type CreateAgentArtifactInput,
  type CreateAgentMessageInput,
  type CreateSwarmSessionInput,
  type CreateSwarmWorkerInput,
  type SwarmIsolationMode,
  type SwarmSessionRecord,
  type SwarmStatus,
  type SwarmWorkerRecord,
  type SwarmWorkerStatus,
} from './repositories/swarm-types.ts';
