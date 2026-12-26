/**
 * @fileoverview Tests for live-import fixes discovered in matrix-test-5:
 * discovered_models validation, consecutive assistant turn coalescing,
 * substantive cold-resume tail/segment filtering, and updated automations SKILL.md.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { PersistedTurnView } from '../src/ipc/harness-contracts.ts';
import { parseAntigravityConversation } from '../src/server/importers/antigravity.adapter.ts';
import { coalesceImportedTurns } from '../src/server/importers/importer-types.ts';
import { resolveConfiguredDefaultModel } from '../src/server/registry/default-model.helper.ts';
import { projectColdResumeHistory } from '../src/server/turns/ledger/cold-resume-projector.ts';
import { createEmptyLedger } from '../src/server/turns/ledger/ledger-schema.ts';
import { updateShadowLedgerAfterTurn } from '../src/server/turns/ledger/ledger-updater.ts';

const safeRm = (dir: string) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* win lock */ } };

describe('matrix-test-5 import fixes & updated automations skill', () => {
  it('rejects non-discovered external model IDs and binds active apiKeyId', () => {
    const resolved = resolveConfiguredDefaultModel({
      settings: { orchestration: { orchestrator: { provider: 'gemini', modelId: 'gemini-2.5-pro' } } },
      preferred: { provider: 'gemini', modelId: 'gemini-helium-high' },
      keysRepo: {
        listKeys: () => [{ id: 'key-gem-1', provider: 'gemini', status: 'ACTIVE' } as never],
        listDiscoveredModels: () => [{ provider: 'gemini', modelId: 'gemini-2.5-pro', isVisible: true } as never],
      },
    });
    assert.deepEqual(resolved, {
      provider: 'gemini',
      modelId: 'gemini-2.5-pro',
      apiKeyId: 'key-gem-1',
    });

    // When preferred model IS discovered, keep it and bind active apiKeyId
    const kept = resolveConfiguredDefaultModel({
      preferred: { provider: 'gemini', modelId: 'gemini-2.5-flash' },
      keysRepo: {
        listKeys: () => [{ id: 'key-gem-1', provider: 'gemini', status: 'ACTIVE' } as never],
        listDiscoveredModels: () => [{ provider: 'gemini', modelId: 'gemini-2.5-flash', isVisible: true } as never],
      },
    });
    assert.deepEqual(kept, {
      provider: 'gemini',
      modelId: 'gemini-2.5-flash',
      apiKeyId: 'key-gem-1',
    });
  });

  it('coalesces consecutive Antigravity assistant tool-call steps into single multi-step turns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-ag-coalesce-'));
    try {
      const convId = 'ag-coalesce-1';
      const logs = join(dir, convId, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      const rows = [
        { type: 'USER_INPUT', source: 'USER', created_at: '2026-12-26T10:00:00Z', content: '<USER_REQUEST>Check status</USER_REQUEST>' },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-26T10:00:01Z', model: 'gemini-4-neon-high', thinking: 'Step 1 thought', content: '', input_tokens: 100, output_tokens: 20, tool_calls: [{ name: 'run_command', args: { cmd: 'git status' } }] },
        { type: 'GENERIC', source: 'TOOL', created_at: '2026-12-26T10:00:02Z', content: 'clean' },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-26T10:00:03Z', model: 'gemini-4-neon-high', thinking: 'Step 2 thought', content: '', input_tokens: 150, output_tokens: 30, tool_calls: [{ name: 'read_file', args: { path: 'README.md' } }] },
        { type: 'GENERIC', source: 'TOOL', created_at: '2026-12-26T10:00:04Z', content: '# Matrix' },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-26T10:00:05Z', model: 'gemini-helium-high', thinking: 'Step 3 thought', content: '', input_tokens: 200, output_tokens: 40, tool_calls: [{ name: 'search_files', args: { query: 'foo' } }] },
        { type: 'GENERIC', source: 'TOOL', created_at: '2026-12-26T10:00:06Z', content: '0 matches' },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-26T10:00:07Z', model: 'gemini-helium-high', content: 'Everything is clean.', input_tokens: 250, output_tokens: 50 },
      ];
      writeFileSync(join(logs, 'transcript.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

      const bundle = await parseAntigravityConversation({ conversationId: convId, brainDir: dir });
      assert.equal(bundle.nodes.length, 1);
      const turns = bundle.nodes[0]!.turns;
      assert.equal(turns.length, 2);
      assert.equal(turns[0]!.role, 'user');
      assert.equal(turns[1]!.role, 'assistant');
      assert.equal(turns[1]!.content, 'Everything is clean.');
      assert.equal(turns[1]!.modelId, 'gemini-helium-high');
      assert.equal(turns[1]!.inputTokens, 700);
      assert.equal(turns[1]!.outputTokens, 140);
      assert.equal(turns[1]!.reasoningText, 'Step 1 thought\n\nStep 2 thought\n\nStep 3 thought');
      assert.equal(turns[1]!.events?.length, 6);

      // Direct helper preserves user/system boundaries
      const mixed = coalesceImportedTurns([
        { role: 'system', content: 'sys', createdAt: 't0' },
        { role: 'assistant', content: 'a1', createdAt: 't1' },
        { role: 'assistant', content: 'a2', createdAt: 't2' },
        { role: 'user', content: 'u1', createdAt: 't3' },
        { role: 'assistant', content: 'a3', createdAt: 't4' },
      ]);
      assert.equal(mixed.length, 4);
      assert.equal(mixed[1]!.content, 'a1\n\na2');
    } finally {
      safeRm(dir);
    }
  });

  it('filters blank turns before cold-resume tail slicing and segment sealing', () => {
    const big = 'word '.repeat(5000);
    const makeTurn = (turnIndex: number, role: 'user' | 'assistant', content: string): PersistedTurnView => ({
      id: `t-${turnIndex}`, turnIndex, role, status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro',
      content, attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0,
      createdAt: '2026-12-26T10:00:00Z', events: [],
    });
    const history: PersistedTurnView[] = [
      ...Array.from({ length: 12 }, (_, i) => makeTurn(i, i % 2 === 0 ? 'user' : 'assistant', `Early ${i}: ${big}`)),
      makeTurn(12, 'assistant', ''),
      makeTurn(13, 'assistant', '   '),
      makeTurn(14, 'assistant', ''),
      makeTurn(15, 'assistant', ''),
      makeTurn(16, 'assistant', ''),
      makeTurn(17, 'assistant', ''),
      makeTurn(18, 'assistant', ''),
      makeTurn(19, 'user', 'Follow up question'),
      makeTurn(20, 'assistant', 'Intermediate note'),
      makeTurn(21, 'assistant', 'Final answer'),
    ];
    const proj = projectColdResumeHistory({
      history,
      ledger: createEmptyLedger('s1'),
      cacheState: { isWarm: false, remainingMs: 0, ttlMs: 300_000, reason: 'model_swap', swappedFrom: { provider: 'gemini', modelId: 'gemini-helium-high', isStrictCoordinator: false } },
      prompt: 'continue',
      nextModel: { provider: 'gemini', modelId: 'gemini-2.5-pro', isStrictCoordinator: false },
    });
    assert.equal(proj.projected, true);
    const tail = (proj.messages ?? []).slice(1);
    assert.ok(tail.length > 0);
    assert.ok(tail.every((m) => m.content.trim().length > 0));
    for (let i = 1; i < tail.length; i++) {
      assert.notEqual(tail[i]!.role, tail[i - 1]!.role);
    }
    assert.ok(tail[tail.length - 1]!.content.includes('Intermediate note\n\nFinal answer'));

    // Ledger updater still advances lastTurnIndex monotonically across blank turns
    const updated = updateShadowLedgerAfterTurn({
      ledger: createEmptyLedger('s1'),
      transcript: [
        makeTurn(0, 'user', 'u0'), makeTurn(1, 'assistant', 'a1'),
        makeTurn(2, 'user', 'u2'), makeTurn(3, 'assistant', ''),
        makeTurn(4, 'assistant', ''), makeTurn(5, 'assistant', 'a5'),
      ],
      keepLiveTailTurns: 2,
    });
    assert.equal(updated.lastTurnIndex, 5);
  });

  it('documents updated automation features in built-in matrix-automations-macros SKILL.md', () => {
    const skillPath = join(process.cwd(), 'apps/desktop/src/server/customizations/builtin-skills/matrix-automations-macros/SKILL.md');
    const text = readFileSync(skillPath, 'utf8');
    for (const token of ['args:', 'on_success', 'on_fail', 'timezone', 'Continue in Chat', 'isUnattended: true']) {
      assert.ok(text.includes(token), `SKILL.md missing "${token}"`);
    }
  });
});
