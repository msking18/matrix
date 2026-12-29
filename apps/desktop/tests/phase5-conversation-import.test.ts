/**
 * @fileoverview Phase 5 External Conversation Importer & Fork-to-Continue test suite:
 * Antigravity multi-node subagent DAG + idempotent dedup, Claude Code branched JSONL,
 * Codex CLI JSONL, Zero-Trust DLP scrubbing, and server-side read_only + fork continuity.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ApiKeysRepository, applyMigrations, DagRepository, MatrixDatabase,
  ProvenanceRepository, TurnsRepository, UsageLedgerRepository,
} from '../../../packages/storage/src/index.ts';
import { DLP_REDACTION_PLACEHOLDER, DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { ProjectGraphService } from '../src/server/project/project-graph-service.ts';
import { importExternalConversation, listExternalConversations } from '../src/server/importers/conversation-import.service.ts';
import { parseClaudeCodeConversation } from '../src/server/importers/claude-code.adapter.ts';
import { parseCodexConversation } from '../src/server/importers/codex.adapter.ts';
import { AgentTurnRunner, type ActiveWorkspaceRunnerView } from '../src/server/turns/agent-turn-runner.ts';
import { TurnExecutionService } from '../src/server/turns/turn-execution-service.ts';
import { revertConversationToTurn } from '../src/server/turns/turn-revert-service.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import type { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import type { QuickChatStore } from '../src/server/registry/quick-chat-store.ts';

const safeRm = (dir: string) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* win lock */ } };
const writeJsonl = (filePath: string, rows: unknown[]) => writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

function createHarness() {
  const root = mkdtempSync(join(tmpdir(), 'matrix-p5-')), wsDir = join(root, 'workspace');
  mkdirSync(join(wsDir, '.matrix'), { recursive: true });
  const db = new MatrixDatabase(join(wsDir, '.matrix', 'matrix.db'));
  applyMigrations(db);
  const dagRepo = new DagRepository(db), turnsRepo = new TurnsRepository(db), usageRepo = new UsageLedgerRepository(db);
  const provRepo = new ProvenanceRepository(db), keysRepo = new ApiKeysRepository(db);
  const projectId = 'proj-p5';
  const projectGraph = new ProjectGraphService(wsDir, { seedDemo: false, dagRepo, projectId });
  const impBase = { projectId, workspaceDir: wsDir, dagRepo, turnsRepo, projectGraph, db };
  return { root, wsDir, db, dagRepo, turnsRepo, usageRepo, provRepo, keysRepo, projectGraph, projectId, impBase, close: () => { db.close(); safeRm(root); } };
}

describe('Phase 5: External Conversation Importers, DLP & Read-Only Forking', () => {
  it('1. Antigravity adapter discovers workspace match, imports multi-node subagent DAG with 0 usage_ledger rows & dedups', async () => {
    const h = createHarness();
    try {
      const brainDir = join(h.root, 'brain'), parentId = 'ag-parent-1', childId = 'ag-child-1';
      const pLogs = join(brainDir, parentId, '.system_generated', 'logs');
      const cLogs = join(brainDir, childId, '.system_generated', 'logs');
      mkdirSync(pLogs, { recursive: true }); mkdirSync(cLogs, { recursive: true });
      const wsUri = pathToFileURL(h.wsDir).href;
      writeJsonl(join(pLogs, 'transcript.jsonl'), [
        { type: 'USER_INPUT', source: 'USER', created_at: '2026-11-28T10:00:01Z', content: `<USER_REQUEST>Build auth middleware</USER_REQUEST>\nActive Workspaces:\n- ${h.wsDir}` },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-11-28T10:00:05Z', model: 'gemini-3-pro', thinking: 'Delegating unit tests to worker.', content: 'Spawning test worker.', input_tokens: 1200, cache_read_tokens: 400, output_tokens: 250, tool_calls: [{ name: 'invoke_subagent', args: { task: 'Write auth tests' } }] },
        { type: 'GENERIC', source: 'TOOL', created_at: '2026-11-28T10:00:09Z', content: JSON.stringify({ conversationId: childId, workspaceUris: [wsUri], status: 'ok' }) },
      ]);
      writeJsonl(join(cLogs, 'transcript.jsonl'), [
        { type: 'USER_INPUT', source: 'USER', created_at: '2026-11-28T10:00:06Z', content: '<USER_REQUEST>Write unit tests for auth middleware</USER_REQUEST>' },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-11-28T10:00:08Z', model: 'gemini-3-flash', thinking: 'Using node:test.', content: 'Auth tests added.', input_tokens: 500, output_tokens: 120 },
      ]);

      const listed = await listExternalConversations({ source: 'antigravity', workspaceDir: h.wsDir, customDirs: { antigravity: brainDir } });
      const parentSummary = listed.find((s) => s.externalId === parentId);
      assert.ok(parentSummary);
      assert.deepEqual([parentSummary.matchesWorkspace, parentSummary.hasSubagents, parentSummary.title], [true, true, 'Build auth middleware']);

      const impOpts = { ...h.impBase, source: 'antigravity' as const, externalId: parentId, mode: 'forkable' as const, customDirs: { antigravity: brainDir } };
      const res = await importExternalConversation(impOpts);
      assert.equal(res.alreadyImported, false);
      assert.equal(res.nodeIds.length, 2);
      assert.ok(res.nodeIds.every((id) => id.startsWith('imp-')));
      assert.deepEqual([res.edgeCount, res.turnCount], [1, 4]);

      const graph = h.dagRepo.getWorkspaceGraph(h.projectId);
      assert.equal(graph.nodes.length, 2);
      assert.equal(graph.edges[0]?.edgeType, 'HOT_SWAP_HANDOFF');
      const rootTx = h.turnsRepo.listNodeTranscript(res.rootNodeId);
      assert.equal(rootTx.length, 2);
      assert.equal(rootTx[1]?.reasoningText, 'Delegating unit tests to worker.');
      assert.deepEqual(rootTx[1]?.events?.map((e) => e.eventType), ['tool_start', 'tool_result']);
      assert.equal(h.usageRepo.listUsageByProject(h.projectId).length, 0);

      const dup = await importExternalConversation(impOpts);
      assert.deepEqual([dup.alreadyImported, dup.rootNodeId, h.dagRepo.getWorkspaceGraph(h.projectId).nodes.length], [true, res.rootNodeId, 2]);
    } finally { h.close(); }
  });

  it('2. Claude Code branched JSONL creates ARENA_FORK + tool_use/tool_result pairing; Codex JSONL pairs call_id & token_count', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-p5-cc-'));
    try {
      const ccFile = join(root, 'cc-session.jsonl');
      writeJsonl(ccFile, [
        { type: 'user', uuid: 'u1', sessionId: 'cc-1', cwd: root, timestamp: '2026-11-28T11:00:00Z', message: { content: 'Inspect app.ts' } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: 'cc-1', timestamp: '2026-11-28T11:00:02Z', message: { model: 'claude-sonnet-4-5', content: [{ type: 'thinking', thinking: 'Read first' }, { type: 'tool_use', id: 'tu-1', name: 'read_file', input: { path: 'app.ts' } }], usage: { input_tokens: 300, output_tokens: 80, cache_read_input_tokens: 100 } } },
        { type: 'user', uuid: 'tr1', parentUuid: 'a1', sessionId: 'cc-1', timestamp: '2026-11-28T11:00:03Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'export const x = 1;' }] } },
        { type: 'assistant', uuid: 'a2', parentUuid: 'tr1', sessionId: 'cc-1', timestamp: '2026-11-28T11:00:04Z', message: { model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Read complete.' }] } },
        { type: 'user', uuid: 'u2a', parentUuid: 'a2', sessionId: 'cc-1', timestamp: '2026-11-28T11:00:05Z', message: { content: 'Path A: refactor' } },
        { type: 'user', uuid: 'u2b', parentUuid: 'a2', sessionId: 'cc-1', timestamp: '2026-11-28T11:00:06Z', message: { content: 'Path B: rewrite' } },
      ]);
      const cc = parseClaudeCodeConversation(ccFile);
      assert.equal(cc.nodes.length, 2);
      assert.equal(cc.edges.length, 1);
      assert.equal(cc.edges[0]?.edgeType, 'ARENA_FORK');
      const toolTurn = cc.nodes[0]!.turns.find((t) => t.events?.length);
      assert.deepEqual(toolTurn?.events?.map((e) => [e.eventType, e.toolName]), [['tool_start', 'read_file'], ['tool_result', 'read_file']]);

      const cxFile = join(root, 'rollout-cx.jsonl');
      writeJsonl(cxFile, [
        { type: 'session_meta', timestamp: '2026-11-28T12:00:00Z', payload: { id: 'cx-1', model: 'gpt-5-codex', cwd: root } },
        { type: 'response_item', timestamp: '2026-11-28T12:00:01Z', payload: { type: 'user_message', content: 'Run tests' } },
        { type: 'response_item', timestamp: '2026-11-28T12:00:02Z', payload: { type: 'function_call', call_id: 'call_42', name: 'shell', arguments: '{"cmd":"npm test"}' } },
        { type: 'response_item', timestamp: '2026-11-28T12:00:03Z', payload: { type: 'function_call_output', call_id: 'call_42', output: 'All tests passed' } },
        { type: 'response_item', timestamp: '2026-11-28T12:00:04Z', payload: { type: 'assistant_message', content: 'Tests green.' } },
        { type: 'event_msg', timestamp: '2026-11-28T12:00:05Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 900, output_tokens: 210, cached_input_tokens: 300 } } } },
      ]);
      const cx = parseCodexConversation(cxFile);
      assert.equal(cx.rootExternalId, 'cx-1');
      assert.equal(cx.nodes[0]?.modelId, 'gpt-5-codex');
      const cxToolEvs = cx.nodes[0]!.turns.flatMap((t) => t.events ?? []);
      assert.deepEqual(cxToolEvs.map((e) => [e.eventType, e.toolName, e.payload.callId]), [['tool_start', 'shell', 'call_42'], ['tool_result', 'shell', 'call_42']]);
      const cxLast = cx.nodes[0]!.turns[cx.nodes[0]!.turns.length - 1]!;
      assert.deepEqual([cxLast.inputTokens, cxLast.outputTokens, cxLast.cacheReadTokens], [900, 210, 300]);
    } finally { safeRm(root); }
  });

  it('3. Zero-Trust DLP scrubbing redacts OpenAI & GitHub secrets before SQLite persistence', async () => {
    const h = createHarness();
    try {
      const openaiSecret = ['sk', 'proj', 'AbCdEf1234567890GhIjKlMnOpQrStUvWxYz9876'].join('-');
      const ghSecret = ['ghp', '1234567890AbCdEfGhIjKlMnOpQrStUvWxYz'].join('_');
      const cxFile = join(h.root, 'secret-session.jsonl');
      writeJsonl(cxFile, [
        { type: 'session_meta', timestamp: '2026-11-28T12:10:00Z', payload: { id: 'cx-sec', model: 'gpt-5-codex', cwd: h.wsDir } },
        { type: 'response_item', timestamp: '2026-11-28T12:10:01Z', payload: { type: 'user_message', content: `Use key ${openaiSecret} to deploy` } },
        { type: 'response_item', timestamp: '2026-11-28T12:10:02Z', payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: `{"token":"${ghSecret}"}` } },
        { type: 'response_item', timestamp: '2026-11-28T12:10:03Z', payload: { type: 'function_call_output', call_id: 'c1', output: `GITHUB_TOKEN=${ghSecret}` } },
        { type: 'response_item', timestamp: '2026-11-28T12:10:04Z', payload: { type: 'assistant_message', content: `Configured ${openaiSecret}` } },
      ]);
      const res = await importExternalConversation({ ...h.impBase, source: 'codex', filePath: cxFile, mode: 'forkable', dlpFirewall: new DlpSecretFirewall() });
      const serialized = JSON.stringify({ node: h.dagRepo.getNode(res.rootNodeId), turns: h.turnsRepo.listNodeTranscript(res.rootNodeId) });
      assert.deepEqual([serialized.includes(openaiSecret), serialized.includes(ghSecret), serialized.includes(DLP_REDACTION_PLACEHOLDER)], [false, false, true]);
    } finally { h.close(); }
  });

  it('4. Server-side read_only blocks turns/revert and forkConversationNode injects <prior_branch_context> with byte-stable system prompt', async () => {
    const h = createHarness();
    try {
      const cxFile = join(h.root, 'ro-session.jsonl');
      writeJsonl(cxFile, [
        { type: 'session_meta', timestamp: '2026-11-28T13:00:00Z', payload: { id: 'cx-ro', model: 'gpt-5-codex', cwd: h.wsDir } },
        { type: 'response_item', timestamp: '2026-11-28T13:00:01Z', payload: { type: 'user_message', content: 'Design the SQLite cache layer' } },
        { type: 'response_item', timestamp: '2026-11-28T13:00:02Z', payload: { type: 'assistant_message', content: 'Use WAL mode with content-addressed snapshots.' } },
      ]);
      const imp = await importExternalConversation({ ...h.impBase, source: 'codex', filePath: cxFile, mode: 'read-only' });
      assert.equal(imp.readOnly, true);
      const tx = h.turnsRepo.listNodeTranscript(imp.rootNodeId);
      const wsView = { workspaceDir: h.wsDir, projectId: h.projectId, dagRepo: h.dagRepo, turnsRepo: h.turnsRepo, usageRepo: h.usageRepo, provRepo: h.provRepo, keysRepo: h.keysRepo } as unknown as ActiveWorkspaceRunnerView;
      const runner = new AgentTurnRunner({ globalRegistry: {} as GlobalRegistryService, getActiveWorkspace: () => wsView });
      const turnSvc = new TurnExecutionService({ workspaceDir: h.wsDir, projectId: h.projectId, dagRepo: h.dagRepo, usageRepo: h.usageRepo, provRepo: h.provRepo, keysRepo: h.keysRepo, turnsRepo: h.turnsRepo });

      await assert.rejects(() => runner.startTurn({ mode: 'project', nodeId: imp.rootNodeId, prompt: 'Continue' }), /read-only/i);
      await assert.rejects(() => turnSvc.dispatchTurn({ nodeId: imp.rootNodeId, prompt: 'Continue' }), /read-only/i);
      await assert.rejects(() => revertConversationToTurn({ db: h.db, workspaceDir: h.wsDir, dagRepo: h.dagRepo, quickChatStore: {} as QuickChatStore, turnRunner: { abortAndAwaitScope: async () => false } }, { mode: 'project', nodeId: imp.rootNodeId, targetTurnId: tx[0]!.id }), /read-only/i);

      const forked = h.projectGraph.forkConversationNode(h.dagRepo, h.projectId, imp.rootNodeId, { turnsRepo: h.turnsRepo });
      assert.deepEqual([forked.node.readOnly, forked.node.source, forked.node.parentNodeId, forked.edge.edgeType], [false, 'matrix', imp.rootNodeId, 'HOT_SWAP_HANDOFF']);
      assert.match(forked.node.cognitiveHandoffMd ?? '', /<MATRIX_COGNITIVE_HANDOFF>/);

      const baseInput = { mode: 'project' as const, nodeId: forked.node.id, prompt: 'Implement the cache TTL' };
      const msgsNoPrior = buildAgentMessages(baseInput, [], {});
      const msgsWithPrior = buildAgentMessages(baseInput, [], { priorBranchContext: forked.node.cognitiveHandoffMd });
      assert.equal(msgsWithPrior[0]!.content, msgsNoPrior[0]!.content);
      assert.match(msgsWithPrior[msgsWithPrior.length - 1]!.content, /<prior_branch_context>/);
      assert.match(msgsWithPrior[msgsWithPrior.length - 1]!.content, /WAL mode with content-addressed snapshots/);
    } finally { h.close(); }
  });
});
