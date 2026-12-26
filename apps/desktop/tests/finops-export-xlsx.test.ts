/**
 * @fileoverview Unit tests for zero-dependency OOXML (.xlsx) workbook writer
 * and structured FinOps Excel / JSON export builders.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildFinOpsJsonPayload, buildFinOpsWorkbookSheets } from '../src/ui/components/finops/finops-export.helper.js';
import { buildXlsxBytes } from '../src/ui/components/core/xlsx-writer.helper.js';

function readZipEntries(bytes) {
  const dec = new TextDecoder();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map();
  let off = 0;
  while (off + 30 <= bytes.length && dv.getUint32(off, true) === 0x04034b50) {
    const compSize = dv.getUint32(off + 18, true);
    const nameLen = dv.getUint16(off + 26, true);
    const extraLen = dv.getUint16(off + 28, true);
    const name = dec.decode(bytes.subarray(off + 30, off + 30 + nameLen));
    const dataStart = off + 30 + nameLen + extraLen;
    out.set(name, dec.decode(bytes.subarray(dataStart, dataStart + compSize)));
    off = dataStart + compSize;
  }
  return out;
}

describe('FinOps Excel (.xlsx) & JSON export', () => {
  const sample = {
    scope: 'all',
    timeframe: '7d',
    dateDay: '2026-12-24',
    dateMonth: '2026-12',
    totals: { dailySpendUsd: 2.5, monthlySpendUsd: 12.34, deadEndWasteUsd: 0.42, inputCostUsd: 10.1, outputCostUsd: 2.24, cacheHitEfficiency: 0.72 },
    cacheSummary: { uncachedInputTokens: 100000, totalCachedReadTokens: 300000, totalCachedWriteTokens: 15000, cacheHitRatio: 0.7229, estimatedSavingsUsd: 1.85 },
    tokenBreakdown: { inputTokens: 100000, cachedReadTokens: 300000, cachedWriteTokens: 15000, outputTokens: 20000, reasoningTokens: 5000 },
    modelBreakdown: [{
      modelId: 'anthropic/claude-opus-5.6',
      provider: 'openrouter',
      turns: 5,
      inputTokens: 100000,
      cachedReadTokens: 300000,
      cachedWriteTokens: 15000,
      outputTokens: 20000,
      reasoningTokens: 5000,
      totalTokens: 440000,
      inputCostUsd: 5.1,
      outputCostUsd: 0.8,
      totalSpendUsd: 5.9,
      cacheHitRatio: 0.7229,
      estimatedCacheSavingsUsd: 1.85,
      avgLatencyMs: 2450,
      deadEndSpendUsd: 0,
    }],
    keyCards: [{ key: { label: 'OpenRouter & <Prod>', provider: 'openrouter', status: 'ACTIVE', dailyBudgetUsd: 10, monthlyBudgetUsd: 100, isFreeTier: false }, dailySpendUsd: 2.5, monthlySpendUsd: 12.34 }],
    spendSeries: [{ label: '2026-12-24', spendUsd: 2.5 }],
    tokenStackSeries: [{ label: '2026-12-24', inputTokens: 100000, cachedReadTokens: 300000, cachedWriteTokens: 15000, outputTokens: 20000, reasoningTokens: 5000 }],
    efficiencyScatter: [{ modelId: 'gemini-3.5-flash-lite', survivingLines: 8, totalGeneratedLines: 10, survivalRate: 0.8, totalSpendUsd: 0 }],
    projectBreakdown: [{ projectName: 'matrix-test-6', turns: 19, inputTokens: 1000, cachedReadTokens: 500, outputTokens: 200, reasoningTokens: 50, totalTokens: 1750, inputCostUsd: 8.0, outputCostUsd: 0.28, deadEndUsd: 0.65, totalSpendUsd: 8.28 }],
    quickChatBreakdown: [{ conversationTitle: 'Orchestration test', provider: 'anthropic', modelId: 'claude-sonnet-5-5', turns: 6, inputTokens: 54, cachedReadTokens: 243612, outputTokens: 7949, reasoningTokens: 0, totalTokens: 294154, inputCostUsd: 0.13, outputCostUsd: 0.08, totalSpendUsd: 0.21 }],
  };

  it('produces a valid multi-sheet .xlsx ZIP archive with numeric cells and escaped XML', () => {
    const sheets = buildFinOpsWorkbookSheets(sample, '7d', 'all');
    assert.deepEqual(sheets.map((s) => s.name), ['Summary', 'By Model', 'API Keys', 'Spend Trend', 'Code ROI', 'By Project', 'Quick Chats']);

    const bytes = buildXlsxBytes(sheets);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.equal(dv.getUint32(0, true), 0x04034b50); // PK\x03\x04
    assert.equal(dv.getUint32(bytes.length - 22, true), 0x06054b50); // PK\x05\x06 EOCD

    const entries = readZipEntries(bytes);
    for (const p of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet7.xml']) {
      assert.ok(entries.has(p), `Missing ZIP entry: ${p}`);
    }
    const wb = entries.get('xl/workbook.xml') || '';
    for (const name of ['Summary', 'By Model', 'API Keys', 'Spend Trend', 'Code ROI', 'By Project', 'Quick Chats']) {
      assert.ok(wb.includes(`name="${name}"`), `Missing sheet tag: ${name}`);
    }

    const keysXml = entries.get('xl/worksheets/sheet3.xml') || '';
    assert.ok(keysXml.includes('OpenRouter &amp; &lt;Prod&gt;'));

    const roiXml = entries.get('xl/worksheets/sheet5.xml') || '';
    assert.ok(roiXml.includes('<v>8</v>'));
    assert.ok(roiXml.includes('<v>10</v>'));
    assert.equal(roiXml.includes('8/10'), false);

    const projXml = entries.get('xl/worksheets/sheet6.xml') || '';
    assert.ok(projXml.includes('Input Cost'));
    assert.ok(projXml.includes('Dead-End Spend'));
    assert.equal(projXml.includes('Daily Spend'), false);

    const quickXml = entries.get('xl/worksheets/sheet7.xml') || '';
    assert.ok(quickXml.includes('Cached Read'));
    assert.ok(quickXml.includes('Reasoning Tokens'));
    assert.ok(quickXml.includes('<v>243612</v>'));
  });

  it('builds structured JSON payload matching workbook sections', () => {
    const payload = buildFinOpsJsonPayload(sample, '7d', 'all');
    assert.equal(payload.scope, 'all');
    assert.equal(payload.timeframe, '7d');
    assert.equal(payload.byModel.length, 1);
    assert.equal(payload.apiKeys.length, 1);
    assert.equal(payload.spendTrend.length, 1);
    assert.equal(payload.codeRoi[0].survivingLines, 8);
    assert.equal(payload.codeRoi[0].totalGeneratedLines, 10);
  });
});
