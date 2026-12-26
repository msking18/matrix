/**
 * @fileoverview Tests for hybrid Automations (timezone cron, unattended fail-closed sandbox,
 * legacy 1-step subagent quirk removal, Continue in Chat promotion) and all 6 Chat Import fixes.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { PersistedTurnView } from '../src/ipc/harness-contracts.ts';
import { computeNextCronRun, isValidTimeZone } from '../src/server/automations/cron-parser.helper.ts';
import { DaemonCronScheduler } from '../src/server/automations/daemon-cron-scheduler.ts';
import { shouldRunStep } from '../src/server/automations/template-vars.helper.ts';
import { WorkflowRunner } from '../src/server/automations/workflow-runner.ts';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { importExternalConversation } from '../src/server/importers/conversation-import.service.ts';
import { resolveConfiguredDefaultModel } from '../src/server/registry/default-model.helper.ts';
import { createEmptyLedger, mergeLedgerUpdate } from '../src/server/turns/ledger/ledger-schema.ts';
import { loadChatLedger, saveChatLedger } from '../src/server/turns/ledger/ledger-store.ts';
import { prepareTurnLedger } from '../src/server/turns/ledger/turn-ledger-bridge.helper.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';

const safeRm = (dir: string) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* win lock */ } };
const writeJsonl = (filePath: string, rows: unknown[]) => writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

describe('Automations Option A & Chat Import 6 Fixes', () => {
  it('computes cron runs in IANA timezones (IST +05:30, NY DST) while keeping default UTC backward-compatible', () => {
    assert.equal(isValidTimeZone('Asia/Kolkata'), true);
    assert.equal(isValidTimeZone('America/New_York'), true);
    assert.equal(isValidTimeZone('Not/A_Zone'), false);

    // Backward-compatible UTC when timezone is omitted
    assert.equal(
      computeNextCronRun('30 14 * * *', new Date('2026-12-06T10:00:00.000Z')).toISOString(),
      '2026-12-06T14:30:00.000Z',
    );
    // 09:00 Asia/Kolkata (+05:30) == 03:30 UTC
    assert.equal(
      computeNextCronRun('0 9 * * *', new Date('2026-12-06T01:00:00.000Z'), 'Asia/Kolkata').toISOString(),
      '2026-12-06T03:30:00.000Z',
    );
    // 09:00 America/New_York in EDT (-04:00, July) == 13:00 UTC
    assert.equal(
      computeNextCronRun('0 9 * * *', new Date('2026-07-10T12:00:00.000Z'), 'America/New_York').toISOString(),
      '2026-07-10T13:00:00.000Z',
    );
    // 09:00 America/New_York in EST (-05:00, Dec) == 14:00 UTC
    assert.equal(
      computeNextCronRun('0 9 * * *', new Date('2026-12-10T12:00:00.000Z'), 'America/New_York').toISOString(),
      '2026-12-10T14:00:00.000Z',
    );
    assert.throws(() => computeNextCronRun('0 9 * * *', new Date('2026-12-10T00:00:00.000Z'), 'Invalid/Zone'), /Invalid IANA timezone/);

    // on_success guard support
    assert.equal(shouldRunStep('on_success', false, ''), true);
    assert.equal(shouldRunStep('on_success', true, 'err'), false);
    assert.equal(shouldRunStep('on_fail', true, 'err'), true);
  });

  it('persists schedule timezone, advances with timezone, enforces unattended fail-closed sandbox & removes subagent-as-shell quirk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'matrix-auto-opt-a-'));
    const plane = await bootstrapWorkspaceControlPlane({
      workspaceDir: join(dir, 'ws'),
      globalDbPath: join(dir, 'global.db'),
      masterPassphrase: 'test-passphrase-123',
      enableLiveHardware: false,
    });
    try {
      const sched = await plane.router.handle('automations:upsertSchedule', {
        workflowId: 'wf-tz',
        name: 'IST Morning Check',
        cronExpr: '0 9 * * *',
        timezone: 'Asia/Kolkata',
      });
      assert.equal(sched.schedule.timezone, 'Asia/Kolkata');

      // Force due and verify scheduler advances using schedule's timezone
      plane.globalRegistry.rawDb.prepare('UPDATE automation_schedules SET next_run_at = ? WHERE id = ?')
        .run('2026-12-06T00:00:00.000Z', sched.schedule.id);
      const bus = new DaemonEventBus();
      const scheduler = new DaemonCronScheduler({
        inboxStore: plane.globalRegistry.automationInbox,
        eventBus: bus,
        executeSchedule: async () => ({
          status: 'COMPLETED', summary: 'All checks green', costUsd: 0.01, totalTokens: 100,
          durationMs: 25, stepResults: [], generatedTaskIds: [],
        }),
      });
      const runs = await scheduler.tickOnce(new Date('2026-12-06T02:00:00.000Z'));
      assert.equal(runs.length, 1);
      const after = plane.globalRegistry.automationInbox.listSchedules().find((s) => s.id === sched.schedule.id);
      assert.equal(after?.nextRunAt, '2026-12-06T03:30:00.000Z');
      assert.equal(plane.globalRegistry.automationInbox.getRun(runs[0]!.id)?.summary, 'All checks green');

      // Promote inbox run to Project DAG node & mark read
      const promotedProj = await plane.router.handle('automations:promoteRunToChat', { runId: runs[0]!.id });
      assert.equal(promotedProj.mode, 'project');
      assert.ok(promotedProj.nodeId);
      assert.ok(plane.globalRegistry.automationInbox.getRun(runs[0]!.id)?.readAt);
      const projTx = plane.resolveRuntime().turnsRepo.listNodeTranscript(promotedProj.nodeId!);
      assert.equal(projTx.length, 1);
      assert.match(projTx[0]!.content, /All checks green/);

      // Promote to Quick Chat
      const promotedQc = await plane.router.handle('automations:promoteRunToChat', {
        workflowName: 'Ad-hoc Run', summary: 'Report output', target: 'quick_chat',
      });
      assert.equal(promotedQc.mode, 'quick_chat');
      assert.ok(promotedQc.conversationId);
      const qcTx = plane.globalRegistry.quickChats.getTranscript(promotedQc.conversationId!).transcript;
      assert.equal(qcTx.length, 1);
      assert.match(qcTx[0]!.content, /Report output/);

      // WorkflowRunner constructs fail-closed policy when isUnattended=true even without deps.sandboxPolicy
      let seenPolicy: { failClosed?: boolean; allowDegradedHost?: boolean } | undefined;
      const runner = new WorkflowRunner({
        dlpFirewall: new DlpSecretFirewall(),
        execShell: async (_cmd, opts) => {
          seenPolicy = { failClosed: opts?.sandboxPolicy?.failClosed, allowDegradedHost: opts?.sandboxPolicy?.allowDegradedHost };
          return { decision: 'BLOCK', output: 'blocked' };
        },
      });
      const rRes = await runner.run({
        id: 'wf-unatt', name: 'Unattended', kind: 'automation', scope: 'workspace', description: '',
        isolation: 'read-only', maxBudgetUsd: 0, maxSteps: 2, createdAt: '', updatedAt: '',
        steps: [{ id: 's1', kind: 'shell', command: 'echo hi', when: 'always' }],
      }, { isUnattended: true });
      assert.equal(rRes.status, 'BLOCKED');
      assert.deepEqual(seenPolicy, { failClosed: true, allowDegradedHost: false });

      // Remove legacy 1-step subagent-as-shell quirk (must call turnService.dispatchTurn, not execSandboxCommand)
      const rt = plane.resolveRuntime();
      rt.automations.setAgentTurnExecutor(undefined as never);
      let shellCalled = false;
      let dispatchCalled = false;
      const origExec = rt.turnService.execSandboxCommand.bind(rt.turnService);
      const origDispatch = rt.turnService.dispatchTurn.bind(rt.turnService);
      rt.turnService.execSandboxCommand = ((args: Parameters<typeof origExec>[0]) => {
        shellCalled = true;
        return origExec(args);
      }) as typeof rt.turnService.execSandboxCommand;
      rt.turnService.dispatchTurn = (async (args: Parameters<typeof origDispatch>[0]) => {
        dispatchCalled = true;
        return { status: 'SUCCESS', turnId: 't1', assistantMessage: `dispatched:${args.prompt}`, costUsd: 0, totalTokens: 5, transcript: [] };
      }) as typeof rt.turnService.dispatchTurn;
      rt.automations.saveWorkflow({
        id: 'wf-sub-only', name: 'Single Subagent', kind: 'automation', scope: 'workspace', description: '',
        isolation: 'read-only', maxBudgetUsd: 0.5, maxSteps: 2, createdAt: '', updatedAt: '',
        steps: [{ id: 'a1', kind: 'subagent', role: 'coder', prompt: 'Summarize recent commits', when: 'always' }],
      });
      const subRes = await rt.automations.invokeWorkflow('wf-sub-only', { nodeId: 'n-manual' });
      assert.equal(shellCalled, false);
      assert.equal(dispatchCalled, true);
      assert.match(subRes.summary, /dispatched:Summarize recent commits/);

      // Regression: non-zero shell exitCode + stale maxSteps triggers on_fail agent step
      const savedOnFail = await plane.router.handle('automations:saveWorkflow', {
        workflow: {
          id: 'wf-on-fail-reg', name: 'On Fail Gate', kind: 'automation', scope: 'workspace', description: '',
          isolation: 'read-only', maxBudgetUsd: 0.25, maxSteps: 2, createdAt: '', updatedAt: '',
          steps: [
            { id: 'check', kind: 'shell', command: 'git status --nonexistent-matrix-flag', when: 'always' },
            { id: 'gate', kind: 'shell', command: 'node --version', when: 'on_success' },
            { id: 'triage', kind: 'agent', role: 'reviewer', prompt: 'Triage: {{steps.check.output}}', when: 'on_fail' },
          ],
        },
      });
      assert.ok(savedOnFail.workflow.maxSteps >= 3);
      let triagePrompt = '';
      rt.automations.setAgentTurnExecutor(async ({ prompt }) => { triagePrompt = prompt; return { output: 'root cause', costUsd: 0, totalTokens: 5, status: 'COMPLETED' }; });
      const failRun = await rt.automations.invokeWorkflow(savedOnFail.workflow.id);
      assert.equal(failRun.stepResults[0]?.status, 'FAILED');
      assert.equal(failRun.stepResults[1]?.status, 'SKIPPED');
      assert.equal(failRun.stepResults[2]?.status, 'COMPLETED');
      assert.match(triagePrompt, /Triage:\s+\S+/);
    } finally {
      plane.close();
      safeRm(dir);
    }
  });

  it('applies all Chat Import fixes (IDLE status, default model fallback, ledger swap inference, forked ledger seed)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'matrix-import-fixes-'));
    const wsDir = join(dir, 'ws');
    const plane = await bootstrapWorkspaceControlPlane({
      workspaceDir: wsDir,
      globalDbPath: join(dir, 'global.db'),
      masterPassphrase: 'test-passphrase-123',
      enableLiveHardware: false,
    });
    try {
      const rt = plane.resolveRuntime();
      // Configure an active Gemini key and default orchestrator model
      await plane.router.handle('vault:storeKey', { id: 'key-gemini-test', provider: 'gemini', label: 'Gemini Active', plaintextKey: 'AIzaTestKey1234567890' });
      await plane.router.handle('settings:update', { orchestration: { orchestrator: { provider: 'gemini', modelId: 'gemini-2.5-pro' } } });

      // Default model helper skips unconfigured providers and 'external-imported'
      const fallback = resolveConfiguredDefaultModel({
        settings: rt.workspaceService.getSettings(),
        keysRepo: rt.keysRepo,
        preferred: { provider: 'openai', modelId: 'external-imported' },
      });
      assert.equal(fallback.provider, 'gemini');
      assert.equal(fallback.modelId, 'gemini-2.5-pro');

      const cxWritable = join(dir, 'cx-writable.jsonl');
      writeJsonl(cxWritable, [
        { type: 'session_meta', timestamp: '2026-12-01T10:00:00Z', payload: { id: 'cx-w1', model: 'gpt-5-codex', cwd: wsDir } },
        { type: 'response_item', timestamp: '2026-12-01T10:00:01Z', payload: { type: 'user_message', content: 'Refactor auth module' } },
        { type: 'response_item', timestamp: '2026-12-01T10:00:02Z', payload: { type: 'assistant_message', content: 'Extracted middleware.' } },
      ]);
      const impWritable = await plane.router.handle('conversation:importExternal', {
        source: 'codex', filePath: cxWritable, mode: 'forkable',
      });
      const wNode = rt.dagRepo.getNode(impWritable.rootNodeId)!;
      assert.equal(wNode.status, 'IDLE');
      assert.equal(wNode.activeProvider, 'gemini');
      assert.equal(wNode.activeModelId, 'gemini-2.5-pro');
      assert.match(wNode.cognitiveHandoffMd ?? '', /model:\s*openai\/gpt-5-codex/);

      // Read-only import stays COMPLETED and preserves external model ID
      const cxRo = join(dir, 'cx-ro.jsonl');
      writeJsonl(cxRo, [
        { type: 'session_meta', timestamp: '2026-12-01T11:00:00Z', payload: { id: 'cx-r1', model: 'gpt-5-codex', cwd: wsDir } },
        { type: 'response_item', timestamp: '2026-12-01T11:00:01Z', payload: { type: 'user_message', content: 'Always keep strict typing enabled.' } },
        { type: 'response_item', timestamp: '2026-12-01T11:00:02Z', payload: { type: 'assistant_message', content: 'Using strict TypeScript config.' } },
      ]);
      const impRo = await importExternalConversation({
        source: 'codex', filePath: cxRo, mode: 'read-only',
        projectId: rt.projectId, workspaceDir: rt.workspaceDir,
        dagRepo: rt.dagRepo, turnsRepo: rt.turnsRepo, projectGraph: rt.projectGraph, db: rt.db,
      });
      const roNode = rt.dagRepo.getNode(impRo.rootNodeId)!;
      assert.equal(roNode.status, 'COMPLETED');
      assert.equal(roNode.activeProvider, 'openai');
      assert.equal(roNode.activeModelId, 'gpt-5-codex');

      // Seed parent ledger pinned item and fork read-only node via IPC
      const wsId = plane.globalRegistry.resolveWorkspaceId(rt.workspaceDir) || rt.projectId;
      saveChatLedger({ mode: 'project', workspaceDir: rt.workspaceDir, scopeKey: `project:${wsId}:${impRo.rootNodeId}` }, mergeLedgerUpdate(
        createEmptyLedger(`project:${wsId}:${impRo.rootNodeId}`),
        { pinnedAdd: [{ id: 'p-1', text: 'Always keep strict typing enabled.', sourceTurnIndex: 0, createdAt: '2026-12-01T11:00:01Z' }] },
      ));
      const forked = await plane.router.handle('conversation:forkNode', { sourceNodeId: impRo.rootNodeId });
      assert.equal(forked.node.activeProvider, 'gemini');
      assert.equal(forked.node.activeModelId, 'gemini-2.5-pro');
      assert.match(forked.node.cognitiveHandoffMd ?? '', /source_origin:\s*codex/);

      const childLedger = loadChatLedger({ mode: 'project', workspaceDir: rt.workspaceDir, scopeKey: `project:${wsId}:${forked.node.id}` });
      assert.ok(childLedger.currentTask.includes('strict typing'));
      assert.ok(childLedger.inherited.some((line) => line.includes(`read_parent_context("${impRo.rootNodeId}")`)));
      assert.ok(childLedger.pinned.some((p) => p.text.includes('strict typing')));

      // Fix #2: missing ledger on imported transcript derives lastExecutedModel -> model_swap + continue profile + notice
      const importedHistory: PersistedTurnView[] = [
        { id: 't0', turnIndex: 0, role: 'user', status: 'COMPLETED', provider: 'openai', modelId: 'gpt-5-codex', content: 'Build API', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0, createdAt: '2026-12-01T10:00:00Z', events: [] },
        { id: 't1', turnIndex: 1, role: 'assistant', status: 'COMPLETED', provider: 'openai', modelId: 'gpt-5-codex', content: 'Built API.', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0, createdAt: '2026-12-01T10:00:05Z', events: [] },
      ];
      const prep = await prepareTurnLedger({
        mode: 'project', workspaceDir: rt.workspaceDir, scopeKey: `project:${wsId}:fresh-imported`,
        history: importedHistory, prompt: 'unrelated question', nextProvider: 'gemini', nextModelId: 'gemini-2.5-pro',
        nextIsStrictCoordinator: false, emitStatus: () => undefined,
      });
      assert.equal(prep.cacheState.reason, 'model_swap');
      assert.equal(prep.projection.profile, 'continue');
      assert.match(prep.modelSwapNotice ?? '', /openai\/gpt-5-codex/);
      assert.match(prep.modelSwapNotice ?? '', /gemini\/gemini-2\.5-pro/);
    } finally {
      plane.close();
      safeRm(dir);
    }
  });
});
