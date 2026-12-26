/**
 * @fileoverview Regression test suite for the 6-item agenda:
 * 1) Telemetry overall stats + scope toggle + cross-midnight live series,
 * 2) Code provenance rename preservation + cost backfill,
 * 3) MCP registry collapsed-by-default toggle (also verified in phase4-mcp-registry),
 * 4) Conversation import workspace attribution + subagent/UUID filtering,
 * 5) New empty workspace initial Design Node creation without FK failure,
 * 6) `@` mention active relevance ranking.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';
import { buildFinOpsSpendSeries } from '../src/features/dashboard/finops-timeframe.ts';
import { backfillProvenanceSpanCosts } from '../src/server/registry/pricing-recompute.helper.ts';
import { applyToolProvEvent } from '../src/server/turns/runtime/provenance-live.helper.ts';
import { reconcileWorkspaceDiskProvenance } from '../src/server/turns/runtime/shell-provenance.helper.ts';
import { listAntigravityConversations } from '../src/server/importers/antigravity.adapter.ts';
import { buildAtItems } from '../src/ui/components/harness/composer-palette-items.js';

const safeRm = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };

describe('6-Item Agenda Regressions', () => {
  it('1. Telemetry shows overall stats when unbound, supports scope=all when bound, and orders cross-midnight live buckets', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'matrix-agenda-finops-'));
    const wsA = join(tmp, 'ws-a'), wsB = join(tmp, 'ws-b'), globalDb = join(tmp, 'global.db');
    mkdirSync(wsA, { recursive: true }); mkdirSync(wsB, { recursive: true });
    try {
      const cpA = await bootstrapWorkspaceControlPlane({ workspaceDir: wsA, globalDbPath: globalDb, enableLiveHardware: false, seedDemo: false });
      const now = new Date().toISOString(), day = now.slice(0, 10), month = now.slice(0, 7);
      cpA.db.raw.prepare(`INSERT INTO usage_ledger (id, timestamp, date_day, date_month, project_id, conversation_node_id, api_key_id, provider, requested_model_id, model_id, was_model_swapped, role, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens, input_cost_usd, output_cost_usd, cost_usd, latency_ms, was_dead_end) VALUES (?, ?, ?, ?, ?, 'n1', NULL, 'gemini', 'gemini-2.5-pro', 'gemini-2.5-pro', 0, 'coder', 1000, 500, 0, 0, 0, 1500, 0.01, 0.02, 0.03, 100, 0)`).run('use-a1', now, day, month, cpA.projectId);
      cpA.close();

      const cpUnbound = await bootstrapWorkspaceControlPlane({ workspaceDir: null, globalDbPath: globalDb, enableLiveHardware: false, seedDemo: false });
      try {
        const unboundRes = await cpUnbound.router.dispatch('dashboard:getFinOpsSummary', { dateDay: day, dateMonth: month, timeframe: 'all' });
        assert.equal(unboundRes.scope, 'all');
        assert.ok(unboundRes.totals.monthlySpendUsd >= 0.03, 'unbound telemetry aggregates registered projects');
      } finally { cpUnbound.close(); }

      const cpB = await bootstrapWorkspaceControlPlane({ workspaceDir: wsB, globalDbPath: globalDb, enableLiveHardware: false, seedDemo: false });
      try {
        const wsOnly = await cpB.router.dispatch('dashboard:getFinOpsSummary', { dateDay: day, dateMonth: month, timeframe: 'all', scope: 'workspace' });
        const allRes = await cpB.router.dispatch('dashboard:getFinOpsSummary', { dateDay: day, dateMonth: month, timeframe: 'all', scope: 'all' });
        assert.equal(wsOnly.scope, 'workspace');
        assert.equal(wsOnly.totals.monthlySpendUsd, 0);
        assert.equal(allRes.scope, 'all');
        assert.ok(allRes.totals.monthlySpendUsd >= 0.03);
      } finally { cpB.close(); }

      const series = buildFinOpsSpendSeries([
        { id: '1', timestamp: '2026-11-28T23:10:00Z', dateDay: '2026-11-28', dateMonth: '2026-11', projectId: 'p', conversationNodeId: 'n', apiKeyId: null, provider: 'gemini', requestedModelId: 'm', modelId: 'm', wasModelSwapped: false, role: 'coder', inputTokens: 10, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 20, costUsd: 0.01, latencyMs: 10, wasDeadEnd: false },
        { id: '2', timestamp: '2026-11-29T01:15:00Z', dateDay: '2026-11-29', dateMonth: '2026-11', projectId: 'p', conversationNodeId: 'n', apiKeyId: null, provider: 'gemini', requestedModelId: 'm', modelId: 'm', wasModelSwapped: false, role: 'coder', inputTokens: 10, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 20, costUsd: 0.02, latencyMs: 10, wasDeadEnd: false },
      ], 'live');
      assert.equal(series.length, 3);
      assert.equal(series[0]!.label, '11-28 23:00');
      assert.equal(series[2]!.label, '11-29 01:00');
    } finally { safeRm(tmp); }
  });

  it('2. Provenance preserves LLM attribution across manual file moves and backfills $0 span costs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'matrix-agenda-prov-'));
    const ws = join(tmp, 'ws'), globalDb = join(tmp, 'global.db');
    mkdirSync(join(ws, 'game_data'), { recursive: true });
    try {
      const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: globalDb, enableLiveHardware: false, seedDemo: false });
      try {
        const created = await cp.router.dispatch('conversation:createNode', { title: 'Design Root', phase: 'DESIGN' });
        const nodeId = created.node.id, turnId = 'turn-prov-1';
        const code = 'def play():\n    x = 1\n    y = 2\n    return x + y\n';
        writeFileSync(join(ws, 'engine.py'), code, 'utf8');
        const provRepo = new (await import('../../../packages/storage/src/index.ts')).ProvenanceRepository(cp.db);
        applyToolProvEvent({ workspaceDir: ws, projectId: cp.projectId, nodeId, turnId, provider: 'gemini', modelId: 'gemini-4-argon', provRepo }, { kind: 'edit', relPath: 'engine.py', existed: false, nextText: code });
        cp.db.raw.prepare(`INSERT INTO usage_ledger (id, timestamp, date_day, date_month, project_id, conversation_node_id, api_key_id, provider, requested_model_id, model_id, was_model_swapped, role, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens, input_cost_usd, output_cost_usd, cost_usd, latency_ms, was_dead_end) VALUES (?, ?, '2026-11-29', '2026-11', ?, ?, NULL, 'gemini', 'gemini-4-argon', 'gemini-4-argon', 0, 'coder', 100, 100, 0, 0, 0, 200, 0.05, 0.15, 0.20, 50, 0)`).run(`use-${turnId}`, new Date().toISOString(), cp.projectId, nodeId);
        // Move file manually into game_data/ and edit 1 line via LLM tool
        rmSync(join(ws, 'engine.py'));
        const updatedCode = 'from game_data import models\ndef play():\n    x = 1\n    y = 2\n    return x + y\n';
        writeFileSync(join(ws, 'game_data/engine.py'), updatedCode, 'utf8');
        applyToolProvEvent({ workspaceDir: ws, projectId: cp.projectId, nodeId, turnId: 'turn-prov-2', provider: 'gemini', modelId: 'gemini-4-hydrogen', provRepo }, { kind: 'edit', relPath: 'game_data/engine.py', existed: true, prevText: code, nextText: updatedCode });
        reconcileWorkspaceDiskProvenance({ provRepo, workspaceDir: ws, projectId: cp.projectId });
        const backfilled = backfillProvenanceSpanCosts(cp.db.raw);
        assert.ok(backfilled > 0, 'backfilled $0 LLM spans from usage_ledger');
        const spans = provRepo.getFileSpans(cp.projectId, 'game_data/engine.py');
        assert.ok(spans.length > 0);
        assert.ok(spans.every((s) => s.authorType === 'LLM'), 'no lines misattributed to HUMAN after folder move');
        assert.ok(spans.some((s) => s.costUsd > 0), 'file spans show non-zero cost');
      } finally { cp.close(); }
    } finally { safeRm(tmp); }
  });

  it('4. Antigravity importer uses Command Working Directory as primary workspace and filters subagent/hash-only transcripts', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'matrix-agenda-import-'));
    const parentId = '11111111-1111-4111-8111-111111111111';
    const subId = '22222222-2222-4222-8222-222222222222';
    const hashOnlyId = '33333333-3333-4333-8333-333333333333';
    for (const id of [parentId, subId, hashOnlyId]) mkdirSync(join(tmp, id, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(join(tmp, parentId, '.system_generated', 'logs', 'transcript.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-28T10:00:00Z', content: 'Active Workspaces:\n- D:\\Projects\\Matrix\n- D:\\Projects\\matrix-test\nCommand Working Directory: D:\\Projects\\Matrix\n<USER_REQUEST>Build the Matrix app</USER_REQUEST>' }),
      JSON.stringify({ type: 'GENERIC', created_at: '2026-11-28T10:01:00Z', content: `{"conversationId":"${subId}"}` }),
    ].join('\n'));
    writeFileSync(join(tmp, subId, '.system_generated', 'logs', 'transcript.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-28T10:01:05Z', content: '<USER_REQUEST>Subagent prompt</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-28T10:01:10Z', content: 'Done', model: 'gemini-4-neon' }),
    ].join('\n'));
    writeFileSync(join(tmp, hashOnlyId, '.system_generated', 'logs', 'transcript.jsonl'), [
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-28T10:02:00Z', content: 'Internal worker', model: 'gemini-4-neon' }),
    ].join('\n'));
    try {
      const forMatrixTest = await listAntigravityConversations({ brainDir: tmp, workspacePath: 'D:\\Projects\\matrix-test' });
      assert.equal(forMatrixTest.length, 1, 'subagent and untitled hash-only transcripts filtered out');
      assert.equal(forMatrixTest[0]!.externalId, parentId);
      assert.equal(forMatrixTest[0]!.matchesWorkspace, false, 'secondary read-only workspace folder is NOT matched as primary');
      const forMatrix = await listAntigravityConversations({ brainDir: tmp, workspacePath: 'D:\\Projects\\Matrix' });
      assert.equal(forMatrix[0]!.matchesWorkspace, true, 'primary Command Working Directory matches');
    } finally { safeRm(tmp); }
  });

  it('5. Creating an initial Design Node in a fresh empty local workspace works without FK error', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'matrix-agenda-fk-'));
    const ws = join(tmp, 'matrix-test-2'), globalDb = join(tmp, 'global.db');
    mkdirSync(ws, { recursive: true });
    try {
      const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: globalDb, enableLiveHardware: false, seedDemo: false });
      try {
        const created = await cp.router.dispatch('conversation:createNode', { title: 'Design Root', phase: 'DESIGN', parentNodeId: null });
        assert.ok(created.node.id);
        const graph = await cp.router.dispatch('dag:getWorkspaceGraph', {});
        assert.ok(graph.nodes.some((n) => n.id === created.node.id), 'newly created design node is present in workspace graph');
      } finally { cp.close(); }
    } finally { safeRm(tmp); }
  });

  it('6. @ mentions rank exact directory match (@game_data) ahead of nested files inside game_data/', () => {
    const items = buildAtItems({
      rawQ: 'game_data',
      isProj: true,
      ctx: { state: { workspaceFiles: ['game_data/__init__.py', 'game_data/combat.py', 'game_data/engine.py'], workspaceFolders: ['game_data', 'game_data/sub'] } },
      fileResults: ['game_data/__init__.py', 'game_data/combat.py', 'game_data/engine.py'],
      folderResults: ['game_data', 'game_data/sub'],
    });
    assert.ok(items.length >= 4);
    assert.equal(items[0]!.kind, 'folder');
    assert.equal(items[0]!.id, 'game_data');
    assert.equal(items[0]!.label, '@game_data/');
  });
});
