/**
 * @fileoverview Test harness, git worktree helpers, and mock adapters for SwarmOrchestrator tests.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import type { LLMChatRequest, LLMProviderAdapter, ProviderId, StreamChunk } from '../../../packages/shared-types/src/index.ts';
import {
  applyMigrations, MatrixDatabase, ProvenanceRepository,
  SwarmRepository, WorkspaceTasksRepository,
} from '../../../packages/storage/src/index.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { SwarmArtifactStore } from '../src/server/swarm/swarm-artifact-store.ts';
import { SwarmIpcMailbox } from '../src/server/swarm/swarm-ipc-mailbox.ts';
import { SwarmOrchestrator } from '../src/server/swarm/swarm-orchestrator.ts';
import type { SwarmOrchestratorDeps, SwarmToolExecutor } from '../src/server/swarm/swarm-types.ts';
import { SwarmWorktreeCoordinator } from '../src/server/swarm/swarm-worktree-coordinator.ts';

export type StreamHandler = (req: LLMChatRequest, signal?: AbortSignal) => AsyncIterable<StreamChunk> | StreamChunk[];

export function createMockAdapter(handler?: StreamHandler, provider: ProviderId = 'anthropic'): LLMProviderAdapter {
  return {
    provider,
    async discoverModels() { return []; },
    async chat() { throw new Error('Not implemented'); },
    async *chatStream(req: LLMChatRequest, _keyId?: string | null, signal?: AbortSignal) {
      if (handler) {
        for await (const chunk of handler(req, signal)) yield chunk;
      } else {
        yield { type: 'text', text: 'Task finished' };
      }
    },
  };
}

export function createSwarmTestHarness(opts?: {
  handler?: (req: LLMChatRequest, signal?: AbortSignal) => AsyncIterable<StreamChunk> | StreamChunk[];
  workspaceDir?: string;
  workspaceId?: string;
  defaultProvider?: ProviderId;
  defaultModelId?: string;
  getDefaultSwarmBudgetTokens?: () => number | null;
  resolveAdapter?: SwarmOrchestratorDeps['resolveAdapter'] | null;
  executeTool?: SwarmToolExecutor;
  tools?: import('../../../packages/shared-types/src/index.ts').NormalizedToolDefinition[];
}) {
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  const swarmRepo = new SwarmRepository(db);
  const tasksRepo = new WorkspaceTasksRepository(db);
  const provRepo = new ProvenanceRepository(db);
  const eventBus = new DaemonEventBus(100);
  const firewall = new DlpSecretFirewall();
  const artifactStore = new SwarmArtifactStore(swarmRepo, firewall);
  const mailbox = new SwarmIpcMailbox({ swarmRepo, tasksRepo, eventBus, firewall });
  const worktreeCoordinator = new SwarmWorktreeCoordinator();

  const adapter = createMockAdapter(opts?.handler, opts?.defaultProvider ?? 'anthropic');
  const orchestrator = new SwarmOrchestrator({
    projectId: 'test-project',
    workspaceDir: opts?.workspaceDir ?? 'D:/temp/test-ws',
    workspaceId: opts?.workspaceId,
    defaultProvider: opts?.defaultProvider,
    defaultModelId: opts?.defaultModelId,
    getDefaultSwarmBudgetTokens: opts?.getDefaultSwarmBudgetTokens,
    swarmRepo,
    tasksRepo,
    provRepo,
    artifactStore,
    mailbox,
    worktreeCoordinator,
    eventBus,
    tools: opts?.tools,
    executeTool: opts?.executeTool,
    resolveAdapter: opts?.resolveAdapter === null
      ? undefined
      : (opts?.resolveAdapter ?? (async () => ({ adapter, apiKeyId: 'mock-key' }))),
  });

  return {
    db, swarmRepo, tasksRepo, provRepo, eventBus, firewall,
    artifactStore, mailbox, worktreeCoordinator, orchestrator,
  };
}

export function initTempGitRepo(prefix = 'swarm-orch-git-'): string {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'swarm@matrix.local'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Swarm Test'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'shared.ts'), 'export const value = 1;\nexport const tail = 2;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

export const rmSafe = (dir: string): void => {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* Windows temp cleanup */ }
};

export const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const worktreeWriteTool: SwarmToolExecutor = async (ctx, call) => {
  const filePath = String(call.arguments.filePath);
  writeFileSync(join(ctx.workspaceDir!, filePath), String(call.arguments.content), 'utf8');
  return { output: `Wrote ${filePath}`, editedFile: filePath };
};

export async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await waitMs(25);
  }
}
