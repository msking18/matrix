/**
 * @fileoverview Tests for 5 swarm harness fixes (authored .matrix/ merge allowlist, upstream
 * worktree sync, failed-worker block/deadlock breaker, approvalBroker wiring, FAILED status),
 * OpenRouter maxOutputTokens forwarding, and automation step thinkingLevel support.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { LLMChatRequest, ThinkingLevel, WorkflowDefinition } from '../../../packages/shared-types/src/index.ts';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { WorkflowRunner } from '../src/server/automations/workflow-runner.ts';
import { parseWorkflowYaml, serializeWorkflowYaml } from '../src/server/automations/yaml-lite.helper.ts';
import { isMergeableWorkerPath } from '../src/server/swarm/swarm-worktree.helper.ts';
import { createSwarmTestHarness, initTempGitRepo, rmSafe, waitUntil } from './swarm-orchestrator-fixtures.ts';

const writeFileRel = (root: string, rel: string, content: string) => {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
};

const mkWriteTool = async (ctx: { workspaceDir?: string }, call: { name: string; arguments: Record<string, unknown> }) => {
  if (call.name === 'write_file') {
    writeFileRel(ctx.workspaceDir!, String(call.arguments.filePath), String(call.arguments.content));
    return { output: 'written', editedFile: String(call.arguments.filePath) };
  }
  return { output: 'ok' };
};

test('Bug #1: isMergeableWorkerPath allowlists authored .matrix/ configs and worktree merge applies them', async () => {
  assert.equal(isMergeableWorkerPath('.matrix/automations/gate.yaml'), true);
  assert.equal(isMergeableWorkerPath('.matrix/macros/check.yaml'), true);
  assert.equal(isMergeableWorkerPath('.matrix/rules/style.md'), true);
  assert.equal(isMergeableWorkerPath('.matrix/skills/my-skill/SKILL.md'), true);
  assert.equal(isMergeableWorkerPath('src/index.js'), true);

  assert.equal(isMergeableWorkerPath('.matrix/matrix.db'), false);
  assert.equal(isMergeableWorkerPath('.matrix/matrix.db-wal'), false);
  assert.equal(isMergeableWorkerPath('.matrix/ledgers/abc.json'), false);
  assert.equal(isMergeableWorkerPath('.matrix/settings.json'), false);
  assert.equal(isMergeableWorkerPath('.matrix/worktrees/foo/bar.js'), false);
  assert.equal(isMergeableWorkerPath('.git/HEAD'), false);

  const repo = initTempGitRepo('swarm-matrix-allow-');
  try {
    const h = createSwarmTestHarness({
      workspaceDir: repo,
      executeTool: async (ctx, call) => {
        if (call.name === 'write_file') {
          writeFileRel(ctx.workspaceDir!, String(call.arguments.filePath), String(call.arguments.content));
          return { output: 'written', editedFile: String(call.arguments.filePath) };
        }
        return { output: 'ok' };
      },
      handler: async function* (req: LLMChatRequest) {
        if (req.messages.some((m) => m.role === 'tool')) { yield { type: 'text', text: 'created yaml' }; return; }
        yield { type: 'tool_call', toolCall: { id: 'w1', name: 'write_file', arguments: { filePath: '.matrix/automations/gate.yaml', content: 'id: gate\nname: Gate\n' } } };
      },
    });
    const sw = await h.orchestrator.spawnSwarm({
      projectId: 'test-project', title: 'Author Automation', isolationMode: 'worktree',
      workers: [{ id: 'w-auto', name: 'author', role: 'coder' }],
    });
    await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'COMPLETED', 5000);
    const mergedYaml = join(repo, '.matrix', 'automations', 'gate.yaml');
    assert.equal(existsSync(mergedYaml), true);
    assert.match(readFileSync(mergedYaml, 'utf8'), /id: gate/);
    h.orchestrator.dispose();
  } finally { rmSafe(repo); }
});

test('Bug #2: upstream completed worktree edits sync into dependent worker on wakeup and merge cleanly', async () => {
  const repo = initTempGitRepo('swarm-sync-up-');
  let bSawSyncedFile = false;
  let bSawContextNote = false;
  try {
    const h = createSwarmTestHarness({
      workspaceDir: repo,
      executeTool: async (ctx, call) => {
        if (ctx.agentId === 'w-b' && ctx.worktreePath) {
          bSawSyncedFile = existsSync(join(ctx.worktreePath, 'src', 'a.js'));
        }
        return mkWriteTool(ctx, call);
      },
      handler: async function* (req: LLMChatRequest) {
        const sys = req.messages[0]?.content ?? '';
        const hasTool = req.messages.some((m) => m.role === 'tool');
        if (sys.includes('worker-a')) {
          if (hasTool) { yield { type: 'text', text: 'wrote a' }; return; }
          yield { type: 'tool_call', toolCall: { id: 'wa', name: 'write_file', arguments: { filePath: 'src/a.js', content: 'export const a = 42;\n' } } };
          return;
        }
        if (hasTool) { yield { type: 'text', text: 'wrote b' }; return; }
        bSawContextNote = req.messages.some((m) => m.content.includes('Synced upstream dependency files into this worktree') && m.content.includes('src/a.js'));
        yield { type: 'tool_call', toolCall: { id: 'wb', name: 'write_file', arguments: { filePath: 'src/b.js', content: 'import { a } from "./a.js";\nexport const b = a + 1;\n' } } };
      },
    });
    h.tasksRepo.createTask({ id: 't-a', projectId: 'test-project', title: 'Module A', status: 'pending' });
    h.tasksRepo.createTask({ id: 't-b', projectId: 'test-project', title: 'Module B', status: 'pending', blockedBy: ['t-a'] });

    const sw = await h.orchestrator.spawnSwarm({
      projectId: 'test-project', title: 'Staged Worktrees', isolationMode: 'worktree',
      workers: [
        { id: 'w-a', name: 'worker-a', role: 'coder', taskId: 't-a', systemPrompt: 'You are worker-a' },
        { id: 'w-b', name: 'worker-b', role: 'coder', taskId: 't-b', systemPrompt: 'You are worker-b' },
      ],
    });
    await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'COMPLETED', 6000);
    assert.equal(bSawSyncedFile, true);
    assert.equal(bSawContextNote, true);
    assert.equal(existsSync(join(repo, 'src', 'a.js')), true);
    assert.equal(existsSync(join(repo, 'src', 'b.js')), true);
    h.orchestrator.dispose();
  } finally { rmSafe(repo); }
});

test('Bug #3 & #7: failed worker blocks task, breaks dependent deadlock, applies sibling edits & marks swarm FAILED', async () => {
  const repo = initTempGitRepo('swarm-fail-status-');
  const seenMaxTokens: Array<number | undefined> = [];
  try {
    const h = createSwarmTestHarness({
      workspaceDir: repo,
      executeTool: mkWriteTool,
      handler: async function* (req: LLMChatRequest) {
        seenMaxTokens.push(req.maxOutputTokens);
        const sys = req.messages[0]?.content ?? '';
        if (sys.includes('failer')) throw new Error('openrouter HTTP 402: credit limit');
        if (req.messages.some((m) => m.role === 'tool')) { yield { type: 'text', text: 'ok' }; return; }
        yield { type: 'tool_call', toolCall: { id: 'ok1', name: 'write_file', arguments: { filePath: 'src/ok.js', content: 'export const ok = true;\n' } } };
      },
    });
    h.tasksRepo.createTask({ id: 't-fail', projectId: 'test-project', title: 'Fail Task', status: 'pending' });
    h.tasksRepo.createTask({ id: 't-dep', projectId: 'test-project', title: 'Dep Task', status: 'pending', blockedBy: ['t-fail'] });
    h.tasksRepo.createTask({ id: 't-ok', projectId: 'test-project', title: 'OK Task', status: 'pending' });

    const sw = await h.orchestrator.spawnSwarm({
      projectId: 'test-project', title: 'Partial Failure', isolationMode: 'worktree',
      workers: [
        { id: 'w-fail', name: 'failer', role: 'coder', taskId: 't-fail', systemPrompt: 'You are failer' },
        { id: 'w-dep', name: 'dep', role: 'coder', taskId: 't-dep', systemPrompt: 'You are dep' },
        { id: 'w-ok', name: 'okw', role: 'coder', taskId: 't-ok', systemPrompt: 'You are okw' },
      ],
    });
    await waitUntil(() => h.swarmRepo.getSession(sw.session.id)?.status === 'FAILED', 6000);
    assert.equal(h.tasksRepo.getTaskById('t-fail')?.status, 'blocked');
    assert.equal(h.swarmRepo.getWorker('w-dep')?.status, 'ABORTED');
    assert.equal(h.swarmRepo.getWorker('w-ok')?.status, 'COMPLETED');
    assert.equal(existsSync(join(repo, 'src', 'ok.js')), true);
    assert.equal(seenMaxTokens.every((v) => v === 16384), true);
    assert.ok(h.eventBus.recent(50, ['swarm.worker.failed']).length >= 1);
    h.orchestrator.dispose();
  } finally { rmSafe(repo); }
});

test('Automation thinkingLevel round-trips YAML, forwards to agent step executor, and is documented in SKILL.md', async () => {
  const wf: WorkflowDefinition = {
    id: 'wf-think', name: 'Think Flow', kind: 'automation', scope: 'workspace',
    description: 'Uses high thinking', isolation: 'read-only', maxBudgetUsd: 0.5, maxSteps: 2,
    createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z',
    steps: [{ id: 'a1', kind: 'agent', role: 'reviewer', provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: 'high', prompt: 'Review diff', when: 'always' }],
  };
  const parsed = parseWorkflowYaml(serializeWorkflowYaml(wf));
  assert.equal(parsed.steps[0]?.thinkingLevel, 'high');

  let seenThink: ThinkingLevel | undefined;
  const runner = new WorkflowRunner({
    dlpFirewall: new DlpSecretFirewall(),
    execShell: async () => ({ decision: 'ALLOW', output: '' }),
    runAgentStep: async (p) => { seenThink = p.thinkingLevel; return { output: 'done', costUsd: 0, totalTokens: 10, status: 'COMPLETED' }; },
  });
  await runner.run(parsed);
  assert.equal(seenThink, 'high');

  const skillText = readFileSync(join(process.cwd(), 'apps/desktop/src/server/customizations/builtin-skills/matrix-automations-macros/SKILL.md'), 'utf8');
  assert.match(skillText, /thinkingLevel/);
  assert.match(skillText, /Do not chain or redirect/);
});
