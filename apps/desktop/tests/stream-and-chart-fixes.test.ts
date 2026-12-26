/** @fileoverview Regression tests for coalesced turn streaming, rAF UI rendering, and FinOps chart geometry. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnStreamEmitter } from '../src/server/turns/stream-event-emitter.ts';
import { computeRetryBudgets, parsePayloadTooLargeError, resolveProactiveHistoryCharLimit, trimHistoryToCharBudget } from '../src/server/turns/context/prompt-budget.ts';
import { buildFinOpsSpendSeries } from '../src/features/dashboard/finops-timeframe.ts';
import type { UsageLedgerRecord } from '../../../packages/shared-types/src/index.ts';

class MockEl {
  tagName: string;
  children: MockEl[] = [];
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  className = '';
  textContent = '';
  hidden = false;
  open = false;
  scrollTop = 0;
  scrollHeight = 100;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  setAttribute(k: string, v: string): void { this.attrs[k] = String(v); }
  appendChild(c: MockEl): MockEl { this.children.push(c); return c; }
  append(...kids: Array<MockEl | string>): void {
    for (const k of kids) this.children.push(typeof k === 'string' ? Object.assign(new MockEl('#text'), { textContent: k }) : k);
  }
  replaceChildren(...kids: Array<MockEl | string>): void { this.children = []; this.append(...kids); }
  addEventListener(): void {}
  querySelector(): null { return null; }
  get classList() { return { contains: (c: string) => this.className.split(/\s+/).includes(c) }; }
}

const walk = (n: MockEl, pred: (e: MockEl) => boolean): MockEl[] => [
  ...(pred(n) ? [n] : []),
  ...n.children.flatMap((c) => walk(c, pred)),
];

describe('Stream & FinOps Chart Fixes', () => {
  it('createTurnStreamEmitter broadcasts live deltas immediately while coalescing SQLite writes', () => {
    const dbWrites: Array<{ seq: number; eventType: string; text?: string }> = [];
    const replay: Array<{ seq: number; eventType: string; payload: Record<string, unknown> }> = [];
    const liveEvents: Array<{ seq: number; eventType: string }> = [];
    const emitter = createTurnStreamEmitter({
      runId: 'run-1',
      turnId: 'turn-1',
      turnStore: {
        appendEvent(input) {
          dbWrites.push({ seq: input.seq, eventType: input.eventType, text: String(input.payload.text ?? '') });
          return { id: `db-${input.seq}`, turnId: input.turnId, seq: input.seq, eventType: input.eventType, payload: input.payload, createdAt: '2026-11-24T12:00:00Z' };
        },
      },
      replay: replay as never,
      subscribers: [(e) => liveEvents.push({ seq: e.seq, eventType: e.eventType })],
    });

    for (let i = 0; i < 40; i += 1) emitter.emit('thought_delta', { text: 'th ' });
    for (let i = 0; i < 120; i += 1) emitter.emit('assistant_delta', { text: 'ok ' });
    emitter.emit('turn_completed', { status: 'COMPLETED', content: 'ok '.repeat(120) });

    assert.equal(liveEvents.length, 161);
    assert.ok(dbWrites.length <= 5, `Expected coalesced SQLite writes, got ${dbWrites.length}`);
    assert.equal(dbWrites[0]?.eventType, 'thought_delta');
    assert.equal(dbWrites[dbWrites.length - 1]?.eventType, 'turn_completed');
    assert.equal(replay.filter((r) => r.eventType === 'thought_delta').length, 1);
    assert.equal(replay.filter((r) => r.eventType === 'assistant_delta').length, 1);
  });

  it('buildFinOpsSpendSeries fills missing intermediate hourly and daily buckets', () => {
    const mkRow = (id: string, timestamp: string, costUsd: number, totalTokens: number): UsageLedgerRecord => ({
      id, projectId: 'p1', nodeId: 'n1', provider: 'groq', modelId: 'openai/gpt-oss-20b',
      role: 'planner', inputTokens: totalTokens, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0,
      reasoningTokens: 0, totalTokens, costUsd, wasDeadEnd: false, latencyMs: 100,
      dateDay: timestamp.slice(0, 10), dateMonth: timestamp.slice(0, 7), timestamp,
    });
    const hourly = buildFinOpsSpendSeries([
      mkRow('1', '2026-11-24T10:15:00Z', 0.0002, 20000),
      mkRow('2', '2026-11-24T12:45:00Z', 0, 18377),
    ], 'today');
    assert.deepEqual(hourly.map((p) => p.label), ['10:00', '11:00', '12:00']);
    assert.equal(hourly[1]?.tokens, 0);

    const daily = buildFinOpsSpendSeries([
      mkRow('3', '2026-11-20T10:00:00Z', 0.01, 100),
      mkRow('4', '2026-11-22T10:00:00Z', 0.02, 200),
    ], '7d');
    assert.deepEqual(daily.map((p) => p.label), ['2026-11-20', '2026-11-21', '2026-11-22']);
  });

  it('buildSpendVelocityChart keeps bars inside plot bounds, deduplicates Y ticks, and adds legend + token axis', async () => {
    const prevDoc = globalThis.document;
    globalThis.document = {
      createElement: (t: string) => new MockEl(t),
      createElementNS: (_ns: string, t: string) => new MockEl(t),
      createTextNode: (t: string) => Object.assign(new MockEl('#text'), { textContent: t }),
    } as never;
    try {
      const { buildSpendVelocityChart } = await import('../src/ui/components/finops/finops-charts.js');
      const card = buildSpendVelocityChart([
        { label: '10:00', spendUsd: 0.0001746, tokens: 22000 },
        { label: '11:00', spendUsd: 0, tokens: 0 },
        { label: '12:00', spendUsd: 0, tokens: 16377 },
      ], 'today') as unknown as MockEl;

      const rects = walk(card, (n) => n.tagName === 'RECT' && Number(n.attrs.height || 0) > 10);
      assert.equal(rects.length, 2, 'Expected 2 non-zero token bars');
      for (const r of rects) {
        const x = Number(r.attrs.x), w = Number(r.attrs.width);
        assert.ok(x >= 68, `Bar x=${x} bled left of Y-axis (68)`);
        assert.ok(x + w <= 624, `Bar right=${x + w} bled past right axis (624)`);
      }
      const texts = walk(card, (n) => n.tagName === 'TEXT');
      const leftTicks = texts.filter((t) => t.attrs['text-anchor'] === 'end').map((t) => t.textContent);
      assert.equal(new Set(leftTicks).size, leftTicks.length, `Duplicate USD Y-ticks: ${leftTicks.join(', ')}`);
      assert.ok(texts.some((t) => t.textContent === 'Spend (USD)'), 'Missing Spend legend');
      assert.ok(texts.some((t) => t.textContent === 'Tokens'), 'Missing Tokens legend');
      assert.ok(texts.some((t) => t.attrs['text-anchor'] === 'start' && t.textContent.includes('k')), 'Missing right-axis token ticks');
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it('createHarnessTrailController renders thought_delta and flushes assistant_delta cleanly', async () => {
    const prevDoc = globalThis.document;
    globalThis.document = {
      createElement: (t: string) => new MockEl(t),
      createTextNode: (t: string) => Object.assign(new MockEl('#text'), { textContent: t }),
    } as never;
    try {
      const { createHarnessTrailController } = await import('../src/ui/components/harness/harness-stream-renderer.js');
      const host = new MockEl('DIV');
      const trail = createHarnessTrailController(host as never, {});
      const live = trail.beginStreamingTurn('t-1', 'groq', 'openai/gpt-oss-20b');
      live.applyEvent({ eventType: 'thought_delta', payload: { text: 'Planning answer...' } });
      live.applyEvent({ eventType: 'assistant_delta', payload: { text: 'Hello **Groq**' } });
      live.finalize({ status: 'COMPLETED', totalTokens: 50, costUsd: 0 });
      const dump = walk(host, () => true).map((n) => n.textContent).join(' ');
      assert.ok(dump.includes('Planning answer...'));
      assert.ok(dump.includes('Hello'));
      assert.ok(dump.includes('COMPLETED'));
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it('trims bloated chat history proactively on Groq free tier and computes shrunk 413 retry budgets', () => {
    assert.equal(resolveProactiveHistoryCharLimit({ provider: 'groq', isFreeTier: true }), 10_000);
    assert.equal(resolveProactiveHistoryCharLimit({ provider: 'gemini', isFreeTier: false }), 24_000);
    const trimmed = trimHistoryToCharBudget([
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'A'.repeat(16_000) },
      { role: 'user', content: 'recent follow-up' },
    ], 10_000);
    assert.equal(trimmed.length, 2);
    assert.equal(trimmed[1]?.content, 'recent follow-up');
    assert.ok(trimmed[0]!.content.length <= 10_000);
    const parsed = parsePayloadTooLargeError(new Error('groq HTTP 413: Limit 8000, Requested 9494'));
    assert.deepEqual(parsed, { matched: true, limitTokens: 8000 });
    const budgets = computeRetryBudgets({ input: { mode: 'quick_chat', prompt: 'build an RPS game' }, limitTokens: 8000, sysLen: 4000, toolsActive: true });
    assert.ok(budgets.maxHistoryChars <= 4000 && budgets.maxRulesChars <= 2400);
  });

  it('createThoughtPacer paces fast reasoning bursts word-by-word in rAF mode and drains immediately in headless mode', async () => {
    const { createThoughtPacer } = await import('../src/ui/components/core/stream-frame-scheduler.js');
    const sample = 'First analyze the board geometry, then compare win conditions across Rock Paper Scissors mechanics.';
    const paced = createThoughtPacer({ canRaf: true, baseCharsPerSec: 220 });
    paced.enqueue(sample);
    const first = paced.takeNext(false);
    assert.ok(first.length > 0 && first.length < sample.length, `Expected incremental chunk, got ${first.length}/${sample.length}`);
    assert.ok(/\s$/.test(first), `Expected word-boundary ending, got "${first}"`);
    assert.equal(paced.hasPending(), true);
    let rebuilt = first;
    for (let i = 0; i < 60 && paced.hasPending(); i += 1) rebuilt += paced.takeNext(false);
    assert.equal(rebuilt, sample);

    const headless = createThoughtPacer({ canRaf: false });
    headless.enqueue(sample);
    assert.equal(headless.takeNext(false), sample);
    assert.equal(headless.hasPending(), false);
  });
});
