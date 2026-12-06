/**
 * @fileoverview Workspace-scoped IPC handler factory for all 11 `swarm:*` channels.
 */
import type { SwarmIpcChannelMap } from '../../ipc/swarm-contracts.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import type { WorkspaceRuntime } from '../workspace/workspace-runtime.ts';

/** Dependencies injected into {@link createSwarmIpcHandlers}. */
export interface SwarmIpcHandlerDeps {
  getRuntime: (workspaceId?: string) => WorkspaceRuntime;
  globalRegistry?: GlobalRegistryService;
}

type SwarmChannels = keyof SwarmIpcChannelMap;
type TypedSwarmHandlers = {
  [K in SwarmChannels]: (req: SwarmIpcChannelMap[K]['req']) => Promise<SwarmIpcChannelMap[K]['res']>;
};

function resolveSwarmScope(deps: SwarmIpcHandlerDeps, workspaceId?: string) {
  const rt = deps.getRuntime(workspaceId);
  if (!rt.hasWorkspace) throw new Error('No active project workspace is open');
  const wsId = workspaceId?.trim() || deps.globalRegistry?.resolveWorkspaceId(rt.workspaceDir) || rt.projectId;
  return { rt, wsId };
}

function requireNonEmpty(value: string | undefined, label: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(`${label} must be non-empty.`);
  return trimmed;
}

/** Builds typed, explicitly workspace-scoped IPC handlers for `swarm:*` channels. */
export function createSwarmIpcHandlers(deps: SwarmIpcHandlerDeps): TypedSwarmHandlers {
  return {
    'swarm:list': async (req) => {
      const { rt } = resolveSwarmScope(deps, req?.workspaceId);
      return { swarms: rt.swarmOrchestrator.listSwarms(req?.parentNodeId) };
    },

    'swarm:get': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      const swarmId = requireNonEmpty(req.swarmId, 'swarmId');
      const swarm = rt.swarmOrchestrator.getSwarm(swarmId);
      if (!swarm) return { swarm: null, messages: [] };
      const messages = rt.swarmMailbox
        ? rt.swarmMailbox.listSwarmFeed(rt.projectId, swarmId, req.messageLimit)
        : rt.swarmRepo.listMessages({ projectId: rt.projectId, swarmId, limit: req.messageLimit });
      return { swarm, messages };
    },

    'swarm:spawn': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      const title = requireNonEmpty(req.title, 'title');
      if (!Array.isArray(req.workers) || req.workers.length === 0) {
        throw new Error('swarm:spawn requires a non-empty workers array.');
      }
      const swarm = await rt.swarmOrchestrator.spawnSwarm({
        ...req,
        title,
        projectId: req.projectId?.trim() || rt.projectId,
      });
      return { swarm };
    },

    'swarm:cancel': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      const swarmId = requireNonEmpty(req.swarmId, 'swarmId');
      const res = await rt.swarmOrchestrator.cancelSwarm(swarmId);
      return { ok: res.ok, swarmId };
    },

    'swarm:sendMessage': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      const swarmId = requireNonEmpty(req.swarmId, 'swarmId');
      const target = requireNonEmpty(req.workerNameOrId ?? req.workerId, 'workerNameOrId');
      const text = requireNonEmpty(req.text ?? req.message, 'text');
      return rt.swarmOrchestrator.sendHumanMessage(swarmId, target, text);
    },

    'swarm:pauseWorker': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      return rt.swarmOrchestrator.pauseWorker(
        requireNonEmpty(req.swarmId, 'swarmId'),
        requireNonEmpty(req.workerId, 'workerId'),
      );
    },

    'swarm:resumeWorker': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      return rt.swarmOrchestrator.resumeWorker(
        requireNonEmpty(req.swarmId, 'swarmId'),
        requireNonEmpty(req.workerId, 'workerId'),
      );
    },

    'swarm:cancelWorker': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      return rt.swarmOrchestrator.cancelWorker(
        requireNonEmpty(req.swarmId, 'swarmId'),
        requireNonEmpty(req.workerId, 'workerId'),
      );
    },

    'swarm:revertWorker': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      return rt.swarmOrchestrator.revertWorker(
        requireNonEmpty(req.swarmId, 'swarmId'),
        requireNonEmpty(req.workerId, 'workerId'),
      );
    },

    'swarm:getArtifact': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      const artifactId = requireNonEmpty(req.artifactId, 'artifactId');
      return rt.swarmArtifactStore.readSlice(artifactId, { offset: req.offset, limit: req.limit });
    },

    'swarm:resolveConflict': async (req) => {
      const { rt } = resolveSwarmScope(deps, req.workspaceId);
      const swarmId = requireNonEmpty(req.swarmId, 'swarmId');
      if (req.strategy !== 'manual' && req.strategy !== 'agent') {
        throw new Error('strategy must be "manual" or "agent".');
      }
      const swarm = await rt.swarmOrchestrator.resolveConflict(swarmId, {
        strategy: req.strategy,
        instructions: req.instructions,
      });
      return { swarm };
    },
  };
}
