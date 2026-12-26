/** @fileoverview Tests for prefix cache stability, asymmetric history pruning, tool budgets, and observation masking. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { trimHistoryToCharBudget } from '../src/server/turns/context/prompt-budget.ts';
import { applySmallWindowCompaction, buildStepWireMessages } from '../src/server/turns/context/context-compactor.helper.ts';
import { executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { ensureProjectMemoryInitialized } from '../../../packages/memory-bridge/src/index.ts';
import type { ChatMessage } from '../../../packages/shared-types/src/index.ts';
import type { PersistedTurnView } from '../src/ipc/harness-contracts.ts';

const mkTurn = (role: 'user' | 'assistant', content: string, idx: number): PersistedTurnView => ({
  id: `t-${idx}`, turnIndex: idx, role, status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro',
  content, reasoningText: '', costUsd: 0, totalTokens: 10, createdAt: '2026-11-27T00:00:00Z',
});

describe('Context & Input Token Optimization', () => {
  it('buildAgentMessages keeps system prefix byte-stable across @file/@skill mentions and sets cacheBreakpoints', () => {
    const ws = mkdtempSync(join(tmpdir(), 'matrix-ctx-opt-'));
    try {
      mkdirSync(join(ws, 'src'), { recursive: true });
      writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
      writeFileSync(join(ws, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
      const m1 = buildAgentMessages({ mode: 'project', prompt: 'Check a', filePaths: ['src/a.ts'] }, [], { workspaceDir: ws });
      const m2 = buildAgentMessages({ mode: 'project', prompt: 'Check b', filePaths: ['src/b.ts'] }, [], { workspaceDir: ws });
      assert.equal(m1[0]!.content, m2[0]!.content);
      assert.equal(m1[0]!.cacheBreakpoint, true);
      assert.equal(m1.at(-1)!.cacheBreakpoint, true);
      assert.match(m1.at(-1)!.content, /<turn_context>[\s\S]*export const a = 1;[\s\S]*<\/turn_context>/);
      assert.doesNotMatch(m1[0]!.content, /export const a = 1/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('trimHistoryToCharBudget keeps newest 4 messages verbatim and strips bulky code/prose from older turns', () => {
    const bigCode = '```ts\n' + Array.from({ length: 20 }, (_, i) => `const x${i} = ${i};`).join('\n') + '\n```';
    const olderLongProse = 'P'.repeat(2800);
    const turns = [
      mkTurn('user', 'Turn 1 question', 1),
      mkTurn('assistant', `Intro\n${bigCode}\n${olderLongProse}`, 2),
      mkTurn('user', 'Turn 2 question', 3),
      mkTurn('assistant', `Recent ${bigCode}`, 4),
      mkTurn('user', 'Turn 3 question', 5),
      mkTurn('assistant', 'Recent reply', 6),
    ];
    const trimmed = trimHistoryToCharBudget(turns, 24_000);
    assert.equal(trimmed.length, 6);
    assert.ok(trimmed[1]!.content.includes('omitted from older turn'), 'Older bulky code block should be stripped');
    assert.ok(trimmed[1]!.content.length <= 2500, `Older prose should be capped, got ${trimmed[1]!.content.length}`);
    assert.ok(trimmed[3]!.content.includes('const x19 = 19;'), 'Newest 4 messages should remain verbatim');
  });

  it('bounds read_file minified lines, run_shell stdout, list_capabilities skills, and search_memory duplication', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'matrix-tool-bgt-'));
    const agDir = mkdtempSync(join(tmpdir(), 'matrix-tool-ag-'));
    const skDir = mkdtempSync(join(tmpdir(), 'matrix-tool-sk-'));
    try {
      writeFileSync(join(ws, 'min.js'), 'x'.repeat(50_000), 'utf8');
      for (let i = 0; i < 32; i++) {
        const d = join(skDir, i === 5 ? 'prisma-expert' : `skill-${i}`);
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, 'SKILL.md'), `---\nname: ${i === 5 ? 'prisma-expert' : `skill-${i}`}\ndescription: Desc ${i}\n---\nBody`, 'utf8');
      }
      ensureProjectMemoryInitialized(ws, { dataRoot: agDir });
      const scanner = new CustomizationsScanner(ws, { homeDir: agDir, agMemoryDataDir: agDir, skillsGlobalDir: skDir });
      const ctx = { mode: 'project' as const, workspaceDir: ws, scanner, turnService: { execSandboxCommand: () => ({ command: 'echo', decision: 'AUTO_APPROVE' as const, reason: 'ok', sandboxTier: 'TIER1_KERNEL', executed: true, exitCode: 0, output: 'H'.repeat(18_000) + 'T'.repeat(12_000) }) } };
      const rd = await executeAgentTool(ctx, { id: 'r1', name: 'read_file', arguments: { filePath: 'min.js' } });
      assert.ok(rd.output.length <= 1000 && rd.output.includes('line truncated'), `Expected minified line cap, got ${rd.output.length}`);
      const sh = JSON.parse((await executeAgentTool(ctx, { id: 's1', name: 'run_shell', arguments: { command: 'echo' } })).output);
      assert.ok(sh.output.length <= 12_500 && sh.truncatedChars > 0);
      const cap = JSON.parse((await executeAgentTool(ctx, { id: 'c1', name: 'list_capabilities', arguments: {} })).output);
      assert.equal(cap.skills.length, 25);
      assert.ok(cap.totalSkills >= 32 && cap.omittedSkills >= 7);
      const capQ = JSON.parse((await executeAgentTool(ctx, { id: 'c2', name: 'list_capabilities', arguments: { query: 'prisma' } })).output);
      assert.equal(capQ.skills[0]?.name, 'prisma-expert');
      const mem = JSON.parse((await executeAgentTool(ctx, { id: 'm1', name: 'search_memory', arguments: {} })).output);
      assert.ok(mem.projectSummary.length > 0 && mem.projectNodes.length === 0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(agDir, { recursive: true, force: true });
      rmSync(skDir, { recursive: true, force: true });
    }
  });

  it('buildStepWireMessages masks old tool outputs, preserves errors/thoughtSignatures, and caps cacheBreakpoints <= 3', () => {
    const big = 'line\n'.repeat(200);
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'Static sys', cacheBreakpoint: true },
      { role: 'user', content: 'Fix bug', cacheBreakpoint: true },
    ];
    for (let s = 1; s <= 6; s++) {
      msgs.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${s}`, name: 'read_file', arguments: { filePath: `f${s}.ts` }, ...(s === 1 ? { thoughtSignature: 'sig-1' } : {}) }] });
      msgs.push({ role: 'tool', toolCallId: `c${s}`, toolName: 'read_file', content: s === 2 ? 'Error: ENOENT missing file' : big });
    }
    const wired = buildStepWireMessages(msgs);
    const toolMsgs = wired.filter((m) => m.role === 'tool');
    assert.match(toolMsgs[0]!.content, /^\[read_file f1\.ts — \d+ lines \(\d+ chars\) inspected in step 1/);
    assert.equal(toolMsgs[0]!.toolCallId, 'c1');
    assert.equal(wired.find((m) => m.role === 'assistant')?.toolCalls?.[0]?.thoughtSignature, 'sig-1');
    assert.equal(toolMsgs[1]!.content, 'Error: ENOENT missing file');
    assert.match(toolMsgs[2]!.content, /^\[read_file f3\.ts/);
    assert.equal(toolMsgs[3]!.content, big);
    assert.equal(toolMsgs[5]!.content, big);
    assert.ok(wired.filter((m) => m.cacheBreakpoint).length <= 4);
    assert.equal(toolMsgs[5]!.cacheBreakpoint, true);

    const shortWired = buildStepWireMessages(msgs.slice(0, 6));
    assert.equal(shortWired.filter((m) => m.cacheBreakpoint).length, 3);
    assert.equal(shortWired.at(-1)?.cacheBreakpoint, true);
  });

  it('buildStepWireMessages preserves prefix stability below threshold and quantizes masking by maskBatchStride above it', () => {
    const big = 'line\n'.repeat(600); // 3000 chars (> 2400)
    const makeMsgs = (rounds: number): ChatMessage[] => {
      const m: ChatMessage[] = [
        { role: 'system', content: 'Static sys', cacheBreakpoint: true },
        { role: 'user', content: 'Fix bug', cacheBreakpoint: true },
      ];
      for (let s = 1; s <= rounds; s++) {
        m.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${s}`, name: 'read_file', arguments: { filePath: `f${s}.ts` } }] });
        m.push({ role: 'tool', toolCallId: `c${s}`, toolName: 'read_file', content: big });
      }
      return m;
    };

    const optsHighThreshold = { keepRecentToolSteps: 5, minMaskChars: 2400, maskThresholdChars: 100_000, maskBatchStride: 8 };
    const wired12Below = buildStepWireMessages(makeMsgs(12), optsHighThreshold);
    const tools12Below = wired12Below.filter((m) => m.role === 'tool');
    assert.equal(tools12Below.every((m) => m.content === big), true);

    const optsTrigger = { keepRecentToolSteps: 5, minMaskChars: 2400, maskThresholdChars: 10_000, maskBatchStride: 8 };
    // At 12 rounds with keepRecent=5, rawCutoff=7 -> floor(7/8)*8 = 0 (no masking yet)
    const wired12 = buildStepWireMessages(makeMsgs(12), optsTrigger);
    assert.equal(wired12.filter((m) => m.role === 'tool').every((m) => m.content === big), true);

    // At 13 rounds with keepRecent=5, rawCutoff=8 -> floor(8/8)*8 = 8 (masks rounds 1..8)
    const wired13 = buildStepWireMessages(makeMsgs(13), optsTrigger);
    const tools13 = wired13.filter((m) => m.role === 'tool');
    for (let i = 0; i < 8; i++) assert.match(tools13[i]!.content, /^\[read_file f\d+\.ts/);
    for (let i = 8; i < 13; i++) assert.equal(tools13[i]!.content, big);

    // At 14..16 rounds, rawCutoff is 9..11 -> floor(rawCutoff/8)*8 = 8 (prefix rounds 1..12 stay byte-identical to step 13)
    const wired16 = buildStepWireMessages(makeMsgs(16), optsTrigger);
    const tools16 = wired16.filter((m) => m.role === 'tool');
    for (let i = 0; i < 8; i++) assert.equal(tools16[i]!.content, tools13[i]!.content);
    for (let i = 8; i < 16; i++) assert.equal(tools16[i]!.content, big);
  });

  it('applySmallWindowCompaction compacts oversized history only when contextWindow <= 32768', () => {
    const bigMsgs: ChatMessage[] = [
      { role: 'system', content: 'Static sys', cacheBreakpoint: true },
      ...Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', content: 'X'.repeat(4000) })),
      { role: 'user', content: 'Latest prompt', cacheBreakpoint: true },
    ];
    assert.equal(applySmallWindowCompaction(bigMsgs, { contextWindow: 200_000, modelId: 'gemini-2.5-pro', prompt: 'Latest prompt' }).length, bigMsgs.length);
    const compacted = applySmallWindowCompaction(bigMsgs, { contextWindow: 8_192, modelId: 'qwen2.5:7b', prompt: 'Latest prompt' });
    assert.ok(compacted.length < bigMsgs.length && compacted.some((m) => m.content.includes('<MATRIX_COGNITIVE_HANDOFF>')));
  });
});
