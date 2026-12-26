/**
 * @fileoverview Helper utilities for wiring `WorkspaceRuntimePool`, `ActiveWorkspaceRunnerView`,
 * and workspace initialization inside `workspace-bootstrap`.
 */
import { existsSync, statSync } from 'node:fs';
import { ensureProjectMemoryInitialized } from '../../../../../packages/memory-bridge/src/index.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { backfillNonFreeCloudUsage } from '../registry/pricing-recompute.helper.ts';
import type { ActiveWorkspaceRunnerView, AgentTurnRunner } from '../turns/agent-turn-runner.ts';
import type { ChatWorktreeService } from './chat-worktree-service.ts';
import type { WorkspaceRuntime } from './workspace-runtime.ts';

/** Creates a dynamic property-forwarding proxy around a live target resolver. */
export function liveProxy<T extends object>(getTarget: () => T): T {
  return new Proxy({} as T, {
    get: (_t, prop) => {
      const target = getTarget();
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

/** Projects a bound {@link WorkspaceRuntime} onto an {@link ActiveWorkspaceRunnerView}. */
export function toWorkspaceRunnerView(
  rt: WorkspaceRuntime,
  globalRegistry: GlobalRegistryService,
  explicitWorkspaceId?: string,
): ActiveWorkspaceRunnerView | null {
  if (!rt.hasWorkspace) return null;
  const workspaceId = explicitWorkspaceId?.trim() || globalRegistry.resolveWorkspaceId(rt.workspaceDir) || undefined;
  return {
    workspaceId,
    workspaceDir: rt.workspaceDir,
    projectId: rt.projectId,
    dagRepo: rt.dagRepo,
    dagLifecycle: rt.dagLifecycle,
    turnsRepo: rt.turnsRepo,
    tasksRepo: rt.tasksRepo,
    usageRepo: rt.usageRepo,
    provRepo: rt.provRepo,
    keysRepo: rt.keysRepo,
    enclave: rt.enclave,
    dlpFirewall: rt.dlpFirewall,
    turnService: rt.turnService,
    scanner: rt.scanner,
    skillsManager: rt.skillsManager,
    mcpRegistry: rt.mcpRegistry,
    subagentManager: rt.subagentManager,
    backgroundTaskManager: rt.backgroundTaskManager,
    swarmOrchestrator: rt.swarmOrchestrator,
    swarmMailbox: rt.swarmMailbox,
    swarmArtifactStore: rt.swarmArtifactStore,
    swarmWorktreeCoordinator: rt.swarmWorktreeCoordinator,
    getWorkspaceSettings: () => rt.workspaceSettingsStore.getSettings(),
    getSettings: () => rt.workspaceService.getSettings(),
    isTemporaryNode: (id: string) => rt.projectGraph.isTemporaryNode(id),
    getHandoffUpdatedAt: (id: string) => rt.projectGraph.getNodeOverlay(id).handoffUpdatedAt,
  };
}

const syncedRuntimes = new WeakSet<WorkspaceRuntime>();

/** Synchronizes global registry metadata, `.ag-memory-mcp`, and cloud pricing backfill once per runtime open. */
export async function syncPooledWorkspace(
  rt: WorkspaceRuntime,
  globalRegistry: GlobalRegistryService,
  opts: { seedDemo?: boolean; agMemoryDataDir?: string },
): Promise<void> {
  if (!rt.hasWorkspace || syncedRuntimes.has(rt)) return;
  syncedRuntimes.add(rt);
  const ctx = await rt.workspaceService.getContext();
  globalRegistry.syncWorkspaceOpened(ctx.workspaceDir, ctx.workspaceName, ctx.vcsKind);
  if (!opts.seedDemo && existsSync(rt.workspaceDir) && statSync(rt.workspaceDir).isDirectory()) {
    const s = rt.workspaceService.getSettings();
    if ((s.memoryBackend ?? 'builtin') === 'builtin' && (s.agMemoryAutoHydrate ?? true)) {
      try {
        ensureProjectMemoryInitialized(rt.workspaceDir, { projectName: ctx.workspaceName, dataRoot: opts.agMemoryDataDir });
      } catch (err) {
        console.warn('[workspace-bootstrap] Non-fatal project memory init warning:', err instanceof Error ? err.message : String(err));
      }
    }
    void Promise.resolve().then(() => backfillNonFreeCloudUsage(rt, globalRegistry)).catch(() => undefined);
  }
}

/** Wires `AutomationsService` agent/subagent steps to the live streaming `AgentTurnRunner`. */
export function wireAutomationRunner(rt: WorkspaceRuntime, globalRegistry: GlobalRegistryService, getRunner: () => AgentTurnRunner, worktreeService?: ChatWorktreeService): void {
  rt.automations.setAgentTurnExecutor(async ({ nodeId, prompt, role, provider, modelId, thinkingLevel, isolation }) => {
    const runner = getRunner();
    const wsId = globalRegistry.resolveWorkspaceId(rt.workspaceDir) ?? rt.projectId;
    let createdNodeId: string | null = null;
    let createdQuickChatId: string | null = null;
    const cleanup = () => {
      if (createdNodeId) { try { rt.dagLifecycle.deleteNode(createdNodeId, true); } catch { /* ignore */ } createdNodeId = null; }
      if (createdQuickChatId) { try { globalRegistry.quickChats.delete(createdQuickChatId); } catch { /* ignore */ } createdQuickChatId = null; }
    };
    let targetNodeId = 'global-automation';
    if (rt.hasWorkspace) {
      if (nodeId && rt.dagRepo.getNode(nodeId)) {
        targetNodeId = nodeId;
      } else {
        targetNodeId = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: isolation === 'worktree' ? 'Automation Run (worktree)' : 'Automation Run' }, rt.turnsRepo).node.id;
        createdNodeId = targetNodeId;
      }
    }
    if (isolation === 'worktree' && rt.hasWorkspace && worktreeService) {
      try {
        const wt = await worktreeService.createForNode({ workspaceDir: rt.workspaceDir, nodeId: targetNodeId });
        const existing = rt.dagRepo.getNode(targetNodeId);
        if (existing) rt.dagRepo.upsertNode({ ...existing, isolatedWorkspacePath: wt.worktreePath, vcsBranchOrChangeId: wt.branch });
      } catch { /* non-git workspace falls back to shared */ }
    }
    const effectivePrompt = isolation === 'read-only'
      ? `[ISOLATION: READ-ONLY — Inspect and analyze only; do not edit files or run state-mutating shell commands.]\n\n${prompt}`
      : prompt;
    let started;
    try {
      if (rt.hasWorkspace) {
        started = await runner.startTurn({ mode: 'project', workspaceId: wsId, nodeId: targetNodeId, prompt: effectivePrompt, role, provider, modelId, ...(thinkingLevel ? { thinkingLevel } : {}) });
      } else {
        const noWsMode = globalRegistry.settings.getGlobalSettings().globalAutomationNoWorkspaceMode ?? 'quick_chat';
        if (noWsMode === 'require_workspace') throw new Error('No active project workspace is open (Settings: require_workspace).');
        createdQuickChatId = globalRegistry.quickChats.create({ title: 'Global Automation Run', provider, modelId }).id;
        started = await runner.startTurn({ mode: 'quick_chat', conversationId: createdQuickChatId, prompt: effectivePrompt, role, provider, modelId, ...(thinkingLevel ? { thinkingLevel } : {}) });
      }
    } catch (err) {
      cleanup();
      throw err;
    }
    return new Promise((resolveRun) => {
      let text = '', costUsd = 0, totalTokens = 0;
      const finish = (res: { output: string; costUsd: number; totalTokens: number; status: 'COMPLETED' | 'FAILED' }) => { cleanup(); resolveRun(res); };
      const handle = runner.subscribe(started.runId, (ev) => {
        if (ev.eventType === 'assistant_delta' && typeof ev.payload?.text === 'string') text += ev.payload.text;
        if (ev.eventType === 'turn_completed') {
          costUsd = Number(ev.payload?.costUsd ?? 0); totalTokens = Number(ev.payload?.totalTokens ?? 0);
          finish({ output: text.trim() || String(ev.payload?.content ?? ''), costUsd, totalTokens, status: 'COMPLETED' });
        } else if (ev.eventType === 'turn_error' || ev.eventType === 'turn_aborted') {
          finish({ output: String(ev.payload?.error ?? text ?? 'Turn failed'), costUsd, totalTokens, status: 'FAILED' });
        }
      });
      if (!handle) finish({ output: 'Started turn', costUsd: 0, totalTokens: 0, status: 'COMPLETED' });
    });
  });
}
