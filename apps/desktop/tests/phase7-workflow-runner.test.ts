/**
 * @fileoverview Tests for Phase 7 Task 2: 3-primitive WorkflowRunner, guards, budget cap, and #4 tasks.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { applyMigrations, MatrixDatabase, WorkspaceTasksRepository } from '../../../packages/storage/src/index.ts';
import { WorkflowRunner } from '../src/server/automations/workflow-runner.ts';
import type { WorkflowDefinition } from '../../../packages/shared-types/src/index.ts';

test('WorkflowRunner chains shell -> agent with {{steps.*.output}}, guards, real metrics, and #4 tasks', async () => {
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  const tasksRepo = new WorkspaceTasksRepository(db);
  const runner = new WorkflowRunner({
    dlpFirewall: new DlpSecretFirewall(),
    tasksRepo,
    projectId: 'proj-1',
    execShell: async (cmd) => ({ decision: 'ALLOW', output: `git: ${cmd} -> PR #42`, exitCode: 0 }),
    runAgentStep: async ({ prompt }) => ({
      output: `Summary for ${prompt}\n- [ ] Review PR #42 auth\n- [ ] Check tests`,
      costUsd: 0.0123,
      totalTokens: 850,
    }),
  });

  try {
    const wf: WorkflowDefinition = {
      id: 'pr-triage',
      name: 'PR Triage',
      kind: 'automation',
      scope: 'workspace',
      description: 'Triage PRs',
      isolation: 'read-only',
      maxBudgetUsd: 0.5,
      maxSteps: 5,
      createdAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:00:00Z',
      steps: [
        { id: 's1', kind: 'shell', command: 'gh pr list {{input}}', when: 'always' },
        { id: 's2', kind: 'agent', role: 'reviewer', when: 'on_non_empty', prompt: 'Triage: {{steps.s1.output}}', createReviewTasks: true },
        { id: 's3', kind: 'shell', command: 'echo fallback', when: 'on_fail' },
      ],
    };

    const res = await runner.run(wf, { input: '--state open' });
    assert.equal(res.status, 'COMPLETED');
    assert.equal(res.costUsd, 0.0123);
    assert.equal(res.totalTokens, 850);
    assert.equal(res.stepResults[0].status, 'COMPLETED');
    assert.equal(res.stepResults[1].status, 'COMPLETED');
    assert.equal(res.stepResults[2].status, 'SKIPPED');
    assert.equal(res.generatedTaskIds.length, 2);
    assert.equal(tasksRepo.listTasks({ projectId: 'proj-1' }).length, 2);
  } finally {
    db.close();
  }
});
