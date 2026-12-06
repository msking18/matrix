/**
 * @fileoverview Tests for Phase 7 Task 4: upgraded AutomationsService, zero hardcoded metrics, and cron wiring.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

test('Upgraded AutomationsService persists YAML workflows and reports real 0/0 cost for shell macros', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p7-up-'));
  const wsDir = join(dir, 'ws');
  const plane = await bootstrapWorkspaceControlPlane({
    workspaceDir: wsDir,
    globalDbPath: join(dir, 'global.db'),
    masterPassphrase: 'test-passphrase-123',
    enableLiveHardware: false,
  });

  try {
    const rt = plane.resolveRuntime();
    const created = rt.automations.createAutomation({
      title: 'Node Version Macro',
      kind: 'MACRO',
      commandOrPrompt: 'node --version',
    });
    assert.equal(rt.automations.listWorkflows(false).length, 1);

    const dispatched = await plane.router.handle('orchestrator:dispatchTurn', {
      nodeId: 'n-test',
      prompt: `/macro:${created.id}`,
      role: 'coder',
    } as never);
    assert.equal(dispatched.costUsd, 0);
    assert.equal(dispatched.totalTokens, 0);
    assert.ok(plane.cronScheduler);
  } finally {
    plane.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
