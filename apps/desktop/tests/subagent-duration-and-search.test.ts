/**
 * @fileoverview Regression tests for sub-agent Worked-for duration timestamps
 * and single-file `dirPath` support in `runSearchFiles`.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runSearchFiles } from '../src/server/turns/tools/agent-tools-fs.helper.ts';
import { addUsageSample, createUsageAccumulator, resolveAvgLlmLatencyMs } from '../src/server/turns/context/turn-usage-recorder.ts';
import { buildSubAgentTranscript } from '../src/ui/components/harness/harness-composer-helpers.js';

describe('sub-agent duration & search_files single-file dirPath', () => {
  it('preserves start and completion timestamps on single-turn sub-agent transcript', () => {
    const start = '2026-12-24T07:33:25.200Z';
    const end = '2026-12-24T07:34:17.100Z';
    const entries = buildSubAgentTranscript({
      subagentId: 'sub-test-1',
      status: 'COMPLETED',
      provider: 'openrouter',
      modelId: 'deepseek/deepseek-v4.1-flash',
      createdAt: start,
      completedAt: end,
      costUsd: 0.0059,
      totalTokens: 427321,
      messages: [
        { role: 'user', content: 'Fix bug', createdAt: start },
        { role: 'assistant', content: 'Fixed.', createdAt: end },
      ],
      steps: [
        { kind: 'tool', toolName: 'read_file', text: 'ok', ok: true, seq: 1, createdAt: '2026-12-24T07:33:26.954Z' },
      ],
    });
    const asst = entries.find((e) => e.role === 'assistant');
    assert.ok(asst);
    assert.equal(asst.createdAt, start);
    assert.equal(asst.completedAt, end);
    assert.equal(Date.parse(asst.completedAt) - Date.parse(asst.createdAt), 51_900);
  });

  it('tracks per-turn start/end timestamps on multi-turn follow-up sub-agent runs', () => {
    const entries = buildSubAgentTranscript({
      subagentId: 'sub-test-2',
      status: 'COMPLETED',
      provider: 'openrouter',
      modelId: 'deepseek/deepseek-v4.1-flash',
      createdAt: '2026-12-24T07:30:00.000Z',
      completedAt: '2026-12-24T07:32:00.000Z',
      messages: [
        { role: 'user', content: 'Turn 1', createdAt: '2026-12-24T07:30:00.000Z' },
        { role: 'assistant', content: 'Reply 1', createdAt: '2026-12-24T07:30:40.000Z' },
        { role: 'user', content: 'Turn 2', createdAt: '2026-12-24T07:31:00.000Z' },
        { role: 'assistant', content: 'Reply 2', createdAt: '2026-12-24T07:32:00.000Z' },
      ],
      steps: [],
    });
    const assts = entries.filter((e) => e.role === 'assistant');
    assert.equal(assts.length, 2);
    assert.equal(assts[0].createdAt, '2026-12-24T07:30:00.000Z');
    assert.equal(assts[0].completedAt, '2026-12-24T07:30:40.000Z');
    assert.equal(assts[1].createdAt, '2026-12-24T07:31:00.000Z');
    assert.equal(assts[1].completedAt, '2026-12-24T07:32:00.000Z');
  });

  it('allows runSearchFiles when dirPath points to a single file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-search-file-'));
    try {
      mkdirSync(join(dir, 'js'), { recursive: true });
      writeFileSync(join(dir, 'js', 'app.js'), 'const alpha = 1;\nconst btnPhoto = document.getElementById("btn-photo");\n', 'utf8');
      const res = runSearchFiles({
        mode: 'project',
        wsDir: dir,
        args: { query: 'btnPhoto', dirPath: 'js/app.js' },
      });
      assert.match(res.output, /js\/app\.js:2:.*btnPhoto/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('averages per-request LLM latency instead of recording total multi-step wall-clock duration', () => {
    const acc = createUsageAccumulator('deepseek/deepseek-v4.1-flash');
    addUsageSample(acc, { inputTokens: 100, outputTokens: 20, latencyMs: 1200 });
    addUsageSample(acc, { inputTokens: 100, outputTokens: 20, latencyMs: 1800 });
    addUsageSample(acc, { inputTokens: 100, outputTokens: 20, latencyMs: 1500 });
    assert.equal(resolveAvgLlmLatencyMs(acc, 90_000), 1500);

    const empty = createUsageAccumulator('deepseek/deepseek-v4.1-flash');
    assert.equal(resolveAvgLlmLatencyMs(empty, 4200), 4200);
  });
});
