/**
 * @fileoverview Typed IPC contracts for Swarm orchestration, worker controls,
 * conflict resolution, and paginated lossless artifact inspection (`swarm:*`).
 */
import type {
  SwarmIsolationMode,
  SwarmSessionRecord,
  SwarmStatus,
  SwarmWorkerRecord,
  SwarmWorkerStatus,
} from '../../../../packages/storage/src/index.ts';
import type { ArtifactSliceResult } from '../server/swarm/swarm-artifact-store.ts';
import type { SwarmIpcEnvelope } from '../server/swarm/swarm-ipc-types.ts';
import type { ResolveConflictInput, SpawnSwarmInput, SpawnWorkerInput, SwarmSnapshot } from '../server/swarm/swarm-types.ts';

export type {
  ArtifactSliceResult,
  ResolveConflictInput,
  SpawnSwarmInput,
  SpawnWorkerInput,
  SwarmIpcEnvelope,
  SwarmIsolationMode,
  SwarmSessionRecord,
  SwarmSnapshot,
  SwarmStatus,
  SwarmWorkerRecord,
  SwarmWorkerStatus,
};

/** Allowlisted IPC channel names for Swarm orchestration & inspection. */
export const SWARM_IPC_CHANNELS = [
  'swarm:list',
  'swarm:get',
  'swarm:spawn',
  'swarm:cancel',
  'swarm:sendMessage',
  'swarm:pauseWorker',
  'swarm:resumeWorker',
  'swarm:cancelWorker',
  'swarm:revertWorker',
  'swarm:getArtifact',
  'swarm:resolveConflict',
] as const;

/** Input payload for `swarm:spawn` (defaults `projectId` from active workspace). */
export type SwarmSpawnIpcInput = Omit<SpawnSwarmInput, 'projectId'> & {
  workspaceId?: string;
  projectId?: string;
};

/** Typed IPC request/response map for all 11 `swarm:*` channels. */
export interface SwarmIpcChannelMap {
  'swarm:list': {
    req: { workspaceId?: string; parentNodeId?: string } | undefined;
    res: { swarms: SwarmSnapshot[] };
  };
  'swarm:get': {
    req: { workspaceId?: string; swarmId: string; messageLimit?: number };
    res: { swarm: SwarmSnapshot | null; messages: SwarmIpcEnvelope[] };
  };
  'swarm:spawn': {
    req: SwarmSpawnIpcInput;
    res: { swarm: SwarmSnapshot };
  };
  'swarm:cancel': {
    req: { workspaceId?: string; swarmId: string };
    res: { ok: boolean; swarmId: string };
  };
  'swarm:sendMessage': {
    req: {
      workspaceId?: string;
      swarmId: string;
      workerNameOrId?: string;
      workerId?: string;
      text?: string;
      message?: string;
    };
    res: { ok: boolean; wokeWorker: boolean };
  };
  'swarm:pauseWorker': {
    req: { workspaceId?: string; swarmId: string; workerId: string };
    res: { ok: boolean };
  };
  'swarm:resumeWorker': {
    req: { workspaceId?: string; swarmId: string; workerId: string };
    res: { ok: boolean };
  };
  'swarm:cancelWorker': {
    req: { workspaceId?: string; swarmId: string; workerId: string };
    res: { ok: boolean };
  };
  'swarm:revertWorker': {
    req: { workspaceId?: string; swarmId: string; workerId: string };
    res: { ok: boolean; restoredFiles: string[] };
  };
  'swarm:getArtifact': {
    req: { workspaceId?: string; artifactId: string; offset?: number; limit?: number };
    res: ArtifactSliceResult;
  };
  'swarm:resolveConflict': {
    req: { workspaceId?: string; swarmId: string; strategy: 'manual' | 'agent'; instructions?: string };
    res: { swarm: SwarmSnapshot };
  };
}
