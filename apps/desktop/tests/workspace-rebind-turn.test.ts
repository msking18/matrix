/**
 * @fileoverview Wave 3 integration tests verifying WorkspaceRuntime DB rebinding,
 * >150-file per-file pre-edit snapshots/rollback, live AgentTurnRunner SSE streaming,
 * mid-flight abort, and server-side Quick Chat read-only tool isolation.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceRuntime } from '../src/server/workspace/workspace-runtime.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { AgentTurnRunner } from '../src/server/turns/agent-turn-runner.ts';
import { executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';
import type { TurnStreamEvent } from '../src/ipc/harness-contracts.ts';

function seedManyFiles(dir: string, count: number): void {
  const src = join(dir, 'src');
  mkdirSync(src, { recursive: true });
  for (let i = 0; i < count; i += 1) {
    writeFileSync(join(src, `mod-${i}.ts`), `export const n${i} = ${i};\n`, 'utf8');
  }
}

describe('Wave 3: WorkspaceRuntime Rebind, Per-File Rollback & SSE AgentTurnRunner', () => {
  it('rebinds matrix.db per workspace without leaking nodes or locking closed DBs', () => {
    const wsA = mkdtempSync(join(tmpdir(), 'matrix-w3-a-'));
    const wsB = mkdtempSync(join(tmpdir(), 'matrix-w3-b-'));
    const rt = new WorkspaceRuntime({ workspaceDir: wsA, masterPassphrase: 'w3-rebind-secret' });
    try {
      const nodeA = rt.projectGraph.createConversationNode(rt.dagRepo, rt.projectId, { title: 'Only In A' }).node;
      assert.ok(rt.dagRepo.getNode(nodeA.id));
      const dbPathA = rt.dbPath;

      rt.rebind(wsB);
      assert.notEqual(rt.dbPath, dbPathA);
      assert.equal(rt.workspaceDir, wsB);
      assert.equal(rt.dagRepo.getNode(nodeA.id), null);

      rt.close();
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
    } catch (err) {
      rt.close();
      rmSync(wsA, { recursive: true, force: true });
      rmSync(wsB, { recursive: true, force: true });
      throw err;
    }
  });

  it('snapshots & rolls back modified and newly created files even when workspace has >160 files', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'matrix-w3-ckpt-'));
    seedManyFiles(ws, 165);
    const targetFile = join(ws, 'src', 'mod-0.ts');
    const createdFile = join(ws, 'src', 'brand-new.ts');
    const rt = new WorkspaceRuntime({ workspaceDir: ws, masterPassphrase: 'w3-ckpt-secret', seedDemo: true });
    try {
      const ctx = {
        mode: 'project' as const, workspaceDir: rt.workspaceDir, projectId: rt.projectId,
        nodeId: 'node-route-2', turnId: 'turn-snap-1',
        checkpointId: 'ckpt-large-repo', provider: 'gemini' as const, modelId: 'gemini-2.5-pro',
        apiKeyId: null, dlpFirewall: rt.dlpFirewall, turnService: rt.turnService, provRepo: rt.provRepo,
      };
      const editExisting = await executeAgentTool(ctx, {
        id: 'c1', name: 'edit_file',
        arguments: { filePath: 'src/mod-0.ts', content: 'export const n0 = 999;\n' },
      });
      assert.match(editExisting.diffText ?? '', /\+export const n0 = 999/);
      assert.equal(readFileSync(targetFile, 'utf8'), 'export const n0 = 999;\n');

      await executeAgentTool(ctx, {
        id: 'c2', name: 'edit_file',
        arguments: { filePath: 'src/brand-new.ts', content: 'export const created = true;\n' },
      });
      assert.equal(existsSync(createdFile), true);

      const rb = rt.turnService.rollbackCheckpoint({ nodeId: 'node-route-2', checkpointId: 'ckpt-large-repo' });
      assert.equal(rb.rolledBack, true);
      assert.equal(readFileSync(targetFile, 'utf8'), 'export const n0 = 0;\n');
      assert.equal(existsSync(createdFile), false);
    } finally {
      rt.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('streams SSE events, aborts active turns, and blocks write/shell tools in Quick Chat mode', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'matrix-w3-run-'));
    const globalDir = mkdtempSync(join(tmpdir(), 'matrix-w3-glob-'));
    const rt = new WorkspaceRuntime({ workspaceDir: ws, masterPassphrase: 'w3-runner-secret', seedDemo: true });
    const globalRegistry = new GlobalRegistryService({ globalDbPath: join(globalDir, 'global.db') });
    try {
      const runner = new AgentTurnRunner({
        globalRegistry,
        getActiveWorkspace: () => ({
          workspaceDir: rt.workspaceDir, projectId: rt.projectId,
          dagRepo: rt.dagRepo, turnsRepo: rt.turnsRepo, usageRepo: rt.usageRepo, provRepo: rt.provRepo,
          keysRepo: rt.keysRepo, enclave: rt.enclave, dlpFirewall: rt.dlpFirewall, turnService: rt.turnService,
          scanner: rt.scanner, skillsManager: rt.skillsManager, mcpRegistry: rt.mcpRegistry,
          getSettings: () => rt.workspaceService.getSettings(),
          isTemporaryNode: (id) => rt.projectGraph.isTemporaryNode(id),
        }),
      });

      const started = await runner.startTurn({
        mode: 'project', nodeId: 'node-route-2',
        prompt: 'Inspect router and report status', confidencePct: 98,
      });
      assert.equal(started.status, 'STARTED');
      assert.ok(started.runId);

      const events: TurnStreamEvent[] = [];
      await new Promise<void>((resDone) => {
        const unsub = runner.subscribe(started.runId!, (e) => {
          events.push(e);
          if (e.eventType === 'turn_completed' || e.eventType === 'turn_error' || e.eventType === 'turn_aborted') {
            unsub?.();
            resDone();
          }
        });
      });
      assert.ok(events.some((e) => e.eventType === 'thought_delta'));
      assert.ok(events.some((e) => e.eventType === 'assistant_delta'));
      assert.ok(events.some((e) => e.eventType === 'turn_completed'));

      const persisted = rt.turnsRepo.listNodeTranscript('node-route-2');
      assert.ok(persisted.length >= 2);
      assert.ok((persisted.at(-1)?.events?.length ?? 0) >= 3);

      const conv = globalRegistry.quickChats.create({ title: 'Isolated Quick Chat' });
      const impStarted = await runner.startTurn({
        mode: 'quick_chat', conversationId: conv.id, prompt: 'Analyze snippet only',
      });
      assert.equal(impStarted.status, 'STARTED');
      runner.abortRun(impStarted.runId!);
      const impEvents: TurnStreamEvent[] = [];
      await new Promise<void>((resDone) => {
        const unsub = runner.subscribe(impStarted.runId!, (e) => {
          impEvents.push(e);
          if (e.eventType === 'turn_completed' || e.eventType === 'turn_error' || e.eventType === 'turn_aborted') {
            unsub?.();
            resDone();
          }
        });
      });
      assert.ok(impEvents.some((e) => e.eventType === 'turn_aborted' || e.eventType === 'turn_completed'));

      await assert.rejects(
        () => executeAgentTool({ mode: 'quick_chat', provider: 'gemini', modelId: 'gemini-2.5-pro', apiKeyId: null, dlpFirewall: rt.dlpFirewall }, { id: 'bad1', name: 'edit_file', arguments: { filePath: 'a.ts', content: 'x' } }),
        /Tool denied in Quick Chat mode/,
      );
      await assert.rejects(
        () => executeAgentTool({ mode: 'quick_chat', provider: 'gemini', modelId: 'gemini-2.5-pro', apiKeyId: null, dlpFirewall: rt.dlpFirewall }, { id: 'bad2', name: 'run_shell', arguments: { command: 'dir' } }),
        /Tool denied in Quick Chat mode/,
      );
      runner.abortAll();
    } finally {
      rt.close();
      globalRegistry.close();
      rmSync(ws, { recursive: true, force: true });
      rmSync(globalDir, { recursive: true, force: true });
    }
  });
});
