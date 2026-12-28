import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { calculateTurnCost, getModelPricing } from '../../../packages/metering/src/index.ts';
import { addUsageSample, computeTurnUsageSummary, createUsageAccumulator } from '../src/server/turns/context/turn-usage-recorder.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

describe('Pricing Tiers, Custom Catalog Overrides, and Historical Backfill', () => {
  it('prices gemini-4-argon explicitly and applies >200k tier only per individual request', () => {
    const argon = getModelPricing('gemini', 'gemini-4-argon');
    assert.equal(argon.inputPer1mUsd, 1.25);
    assert.equal(argon.outputPer1mUsd, 10.0);
    assert.equal(argon.contextThresholdTokens, 200_000);

    const under200k = calculateTurnCost({ inputTokens: 100_000, cachedReadTokens: 50_000, outputTokens: 10_000 }, argon, { singleRequest: true });
    assert.ok(Math.abs(under200k.costUsd - (0.1 * 1.25 + 0.05 * 0.3125 + 0.01 * 10.0)) < 1e-9);

    const over200k = calculateTurnCost({ inputTokens: 250_000, outputTokens: 10_000 }, argon, { singleRequest: true });
    assert.ok(Math.abs(over200k.costUsd - (0.25 * 2.5 + 0.01 * 15.0)) < 1e-9);

    // 3 tool steps of 120k each = 360k cumulative, but zero single request > 200k -> base rate applies!
    const acc = createUsageAccumulator('gemini-4-argon');
    for (let i = 0; i < 3; i++) addUsageSample(acc, { inputTokens: 120_000, outputTokens: 1_000, totalTokens: 121_000 });
    const sum = computeTurnUsageSummary(acc, { provider: 'gemini', apiKeyId: null });
    assert.ok(Math.abs(sum.costUsd - (0.36 * 1.25 + 0.003 * 10.0)) < 1e-9);

    const helium = getModelPricing('gemini', 'gemini-helium');
    assert.equal(helium.inputPer1mUsd, 1.5);
    assert.equal(helium.outputPer1mUsd, 7.5);
    const heliumTurn = calculateTurnCost({ inputTokens: 7_973, outputTokens: 14 }, helium, { singleRequest: true });
    assert.ok(Math.abs(heliumTurn.costUsd - (0.007973 * 1.5 + 0.000014 * 7.5)) < 1e-9);
    assert.equal(getModelPricing('gemini', 'gemini-4-carbon').inputPer1mUsd, 4.0);
    assert.equal(getModelPricing('openai', 'gpt-6.3-astra').inputPer1mUsd, 8.0);
    assert.equal(getModelPricing('deepseek', 'deepseek-flash').inputPer1mUsd, 0.27);
  });

  it('persists customPricingCatalog via finops:updateModelPricing and recomputes non-free $0 cloud rows while sparing free/local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mtx-rate-'));
    const plane = await bootstrapWorkspaceControlPlane({ workspaceDir: dir, globalDbPath: join(dir, 'global.db'), masterPassphrase: 'test-passphrase-1234', enableLiveHardware: false, seedDemo: false });
    try {
      plane.keysRepo.upsertKey({ id: 'key-gem-paid', provider: 'gemini', label: 'Paid', keyHint: '...1234', encryptedKey: Buffer.from('enc'), isFreeTier: false, status: 'ACTIVE', alertThresholdPct: 0.8, hardStopOnLimit: true, createdAt: new Date().toISOString() });
      plane.keysRepo.upsertKey({ id: 'key-gem-free', provider: 'gemini', label: 'Free', keyHint: '...free', encryptedKey: Buffer.from('enc'), isFreeTier: true, status: 'ACTIVE', alertThresholdPct: 0.8, hardStopOnLimit: false, createdAt: new Date().toISOString() });
      const day = new Date().toISOString().slice(0, 10), month = day.slice(0, 7), ts = new Date().toISOString();
      plane.db.raw.prepare('INSERT INTO usage_ledger (id,timestamp,date_day,date_month,project_id,conversation_node_id,api_key_id,provider,requested_model_id,model_id,was_model_swapped,role,input_tokens,output_tokens,cached_read_tokens,cached_write_tokens,reasoning_tokens,total_tokens,input_cost_usd,output_cost_usd,cost_usd,latency_ms,was_dead_end) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('use-paid-1', ts, day, month, plane.projectId, 'n1', 'key-gem-paid', 'gemini', 'gemini-4-argon', 'gemini-4-argon', 0, 'coder', 1_000_000, 100_000, 0, 0, 0, 1_100_000, 0, 0, 0, 100, 0);
      plane.db.raw.prepare('INSERT INTO usage_ledger (id,timestamp,date_day,date_month,project_id,conversation_node_id,api_key_id,provider,requested_model_id,model_id,was_model_swapped,role,input_tokens,output_tokens,cached_read_tokens,cached_write_tokens,reasoning_tokens,total_tokens,input_cost_usd,output_cost_usd,cost_usd,latency_ms,was_dead_end) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('use-free-1', ts, day, month, plane.projectId, 'n1', 'key-gem-free', 'gemini', 'gemini-4-argon', 'gemini-4-argon', 0, 'coder', 1_000_000, 100_000, 0, 0, 0, 1_100_000, 0, 0, 0, 100, 0);

      const res = await plane.router.dispatch('finops:updateModelPricing', {
        provider: 'gemini', modelId: 'gemini-4-argon',
        pricing: { inputPer1mUsd: 2.0, cachedReadPer1mUsd: 0.5, cachedWritePer1mUsd: 2.0, outputPer1mUsd: 12.0, reasoningPer1mUsd: 12.0 },
        recalculateExisting: true,
      }) as { updatedCount: number; effectivePricing: { inputPer1mUsd: number } };
      assert.equal(res.updatedCount, 1);
      assert.equal(res.effectivePricing.inputPer1mUsd, 2.0);
      const paidCost = (plane.db.raw.prepare("SELECT cost_usd FROM usage_ledger WHERE id='use-paid-1'").get() as { cost_usd: number }).cost_usd;
      const freeCost = (plane.db.raw.prepare("SELECT cost_usd FROM usage_ledger WHERE id='use-free-1'").get() as { cost_usd: number }).cost_usd;
      assert.ok(Math.abs(paidCost - 3.2) < 1e-6);
      assert.equal(freeCost, 0);

      const summary = await plane.router.dispatch('dashboard:getFinOpsSummary', { dateDay: day, dateMonth: month, timeframe: 'all' }) as { modelPricingByKey?: Record<string, { inputPer1mUsd: number }> };
      assert.equal(summary.modelPricingByKey?.['gemini::gemini-4-argon']?.inputPer1mUsd, 2.0);
    } finally { plane.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('computes cacheDiscountUsd and input/output split for direct OpenAI Responses turns', () => {
    const acc = createUsageAccumulator('gpt-6.3-astra');
    addUsageSample(acc, {
      inputTokens: 100_000,
      cachedReadTokens: 100_000,
      outputTokens: 1_000,
      reasoningTokens: 1_000,
      totalTokens: 202_000,
    });
    const sum = computeTurnUsageSummary(acc, { provider: 'openai', apiKeyId: null });
    assert.ok(Math.abs(sum.inputCostUsd - (0.1 * 8.0 + 0.1 * 0.8)) < 1e-9);
    assert.ok(Math.abs(sum.outputCostUsd - (0.001 * 40.0 + 0.001 * 40.0)) < 1e-9);
    assert.ok(Math.abs(sum.costUsd - (sum.inputCostUsd + sum.outputCostUsd)) < 1e-9);
    assert.ok(Math.abs(sum.cacheDiscountUsd - (0.1 * (8.0 - 0.8))) < 1e-9);
  });
});
