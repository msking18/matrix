/**
 * @fileoverview JSON Schema definitions for Swarm Coordinator and Swarm Worker agent tools.
 */
import type { NormalizedToolDefinition } from '../../../../../../packages/shared-types/src/index.ts';
import { def } from './agent-tools-schemas.helper.ts';

const SEND_AGENT_MESSAGE_DEF = def(
  'send_agent_message',
  'Send a targeted IPC envelope to @worker, coordinator, task:<id>, or subagent:<id> without broadcasting.',
  {
    to: { type: 'string', description: 'Recipient target (@worker, coordinator, task:<taskId>, or subagent:<id>).' },
    kind: { type: 'string', enum: ['contract', 'question', 'blocker', 'handoff', 'status'], description: 'Envelope kind (default "status").' },
    summary: { type: 'string', description: 'Concise message summary (capped at 600 chars, DLP-scrubbed).' },
    taskId: { type: 'string', description: 'Optional associated workspace task ID.' },
    swarmId: { type: 'string', description: 'Optional swarm session ID.' },
    artifactIds: { type: 'array', items: { type: 'string' }, description: 'Optional referenced lossless artifact IDs.' },
    filePaths: { type: 'array', items: { type: 'string' }, description: 'Optional referenced workspace-relative file paths.' },
  },
  ['to', 'summary'],
);

const READ_ARTIFACT_DEF = def(
  'read_artifact',
  'Read a paginated slice from a lossless agent artifact stored in SQLite.',
  {
    artifactId: { type: 'string', description: 'Artifact ID to inspect.' },
    offset: { type: 'number', description: '0-based character offset (default 0).' },
    limit: { type: 'number', description: 'Max characters to return (1-16000, default 4000).' },
  },
  ['artifactId'],
);

const READ_AGENT_OUTPUT_DEF = def(
  'read_agent_output',
  'Read the latest lossless output artifact for a worker or sub-agent ID with pagination.',
  {
    agentId: { type: 'string', description: 'Worker or sub-agent ID whose output artifact to read.' },
    offset: { type: 'number', description: '0-based character offset (default 0).' },
    limit: { type: 'number', description: 'Max characters to return (1-16000, default 4000).' },
  },
  ['agentId'],
);

const WORKER_SPEC_PROPS = {
  id: { type: 'string', description: 'Optional stable worker ID.' },
  name: { type: 'string', description: 'Unique worker handle (e.g. "backend", "frontend").' },
  role: { type: 'string', description: 'Worker role (e.g. "coder", "planner", "reviewer").' },
  taskId: { type: 'string', description: 'Optional workspace task ID assigned to this worker.' },
  taskPrompt: { type: 'string', description: 'Focused task instructions for the worker.' },
  systemPrompt: { type: 'string', description: 'Optional custom system prompt.' },
  isolationMode: { type: 'string', enum: ['shared', 'worktree'], description: 'Optional per-worker isolation override.' },
  modelId: { type: 'string', description: 'Optional model override.' },
  provider: { type: 'string', description: 'Optional provider override.' },
  isLocalModel: { type: 'boolean', description: 'Whether this worker uses a local model.' },
};

export const SWARM_COORDINATOR_TOOLS: NormalizedToolDefinition[] = [
  def('spawn_swarm', 'Spawn a coordinated team of peer workers for parallel or task-dependent execution.', {
    title: { type: 'string', description: 'Concise swarm session title.' },
    description: { type: 'string', description: 'Optional overall goal description.' },
    isolationMode: { type: 'string', enum: ['shared', 'worktree'], description: 'Workspace isolation mode (default "shared"). In "worktree" mode, completed upstream blockedBy edits sync into dependent worktrees and authored .matrix/{automations,macros,rules,skills}/ files merge back while DB/state files stay isolated.' },
    budgetUsd: { type: 'number', description: 'Optional USD spend cap.' },
    budgetTokens: { type: 'number', description: 'Optional total token budget cap.' },
    maxConcurrentWorkers: { type: 'number', description: 'Max concurrent workers (default 4).' },
    contractLockFiles: { type: 'array', items: { type: 'string' }, description: 'Optional shared contract files to lock in worktree mode.' },
    workers: { type: 'array', description: 'Worker definitions.', items: { type: 'object', properties: WORKER_SPEC_PROPS, required: ['name', 'role'] } },
  }, ['title', 'workers']),
  def('check_swarm', 'Inspect status, workers, spend, and conflict report of a swarm session or list active swarms.', {
    swarmId: { type: 'string', description: 'Optional swarm ID; omit to list swarms.' },
  }),
  def('cancel_swarm', 'Cancel a running swarm session, abort its workers, and clean up worktrees.', {
    swarmId: { type: 'string', description: 'ID of the swarm session to cancel.' },
  }, ['swarmId']),
  SEND_AGENT_MESSAGE_DEF,
  READ_ARTIFACT_DEF,
  READ_AGENT_OUTPUT_DEF,
  def('resolve_swarm_conflict', 'Resolve a swarm in CONFLICT status via manual cleanup or an agent merge pass.', {
    swarmId: { type: 'string', description: 'ID of the conflicted swarm session.' },
    strategy: { type: 'string', enum: ['manual', 'agent'], description: 'Conflict resolution strategy.' },
    instructions: { type: 'string', description: 'Optional resolution instructions when strategy is "agent".' },
  }, ['swarmId', 'strategy']),
];

export const SWARM_WORKER_TOOLS: NormalizedToolDefinition[] = [
  SEND_AGENT_MESSAGE_DEF,
  READ_ARTIFACT_DEF,
  READ_AGENT_OUTPUT_DEF,
  def('wait_for_message', 'Pause execution cleanly with zero token cost until an incoming IPC, human reply, or task update arrives.', {
    reason: { type: 'string', description: 'Optional reason for waiting.' },
  }),
];
