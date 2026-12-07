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

    rt.automations.saveWorkflow({
      id: 'tpl-multi', name: 'Multi Macro', kind: 'macro', scope: 'workspace',
      description: 'Shell + agent', isolation: 'shared', maxBudgetUsd: 0.25, maxSteps: 3,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      steps: [
        { id: 's1', kind: 'shell', command: 'node --version', when: 'always' },
        { id: 'a1', kind: 'agent', role: 'coder', prompt: 'Summarize {{steps.s1.output}}', when: 'on_non_empty' },
      ],
    });
    const updated = rt.automations.updateAutomation({ id: 'tpl-multi', provider: 'groq', modelId: 'openai/gpt-oss-20b' });
    assert.equal(updated.provider, 'groq');
    assert.equal(updated.modelId, 'openai/gpt-oss-20b');

    let seen: { provider?: string; modelId?: string } = {};
    rt.automations.setAgentTurnExecutor(async (p) => {
      seen = { provider: p.provider, modelId: p.modelId };
      return { output: 'ok', costUsd: 0, totalTokens: 10, status: 'COMPLETED' };
    });
    await rt.automations.invokeAutomation({ automationId: 'tpl-multi', parentNodeId: 'n-test' });
    assert.equal(seen.provider, 'groq');
    assert.equal(seen.modelId, 'openai/gpt-oss-20b');
  } finally {
    plane.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
