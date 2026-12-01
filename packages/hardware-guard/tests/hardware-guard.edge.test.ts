/**
 * @fileoverview Edge-case regression tests for `@matrix/hardware-guard`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  WorkloadAdmissionController,
  estimateModelVramMb,
  type HardwareSnapshot,
  type LocalModelRuntimeStatus,
} from '../src/index.ts';

function makeSnap(overrides: Partial<HardwareSnapshot> = {}): HardwareSnapshot {
  return {
    sampledAt: '2026-11-18T12:00:00.000Z',
    cpuUtilizationPct: 25,
    ramTotalMb: 32768,
    ramUsedMb: 12000,
    swapUtilizationPct: 0,
    gpus: [{ index: 0, name: 'RTX 4090', utilizationPct: 30, vramTotalMb: 24000, vramUsedMb: 8000 }],
    ...overrides,
  };
}

describe('hardware-guard edge remediation', () => {
  it('resolves underscored fp16/bf16 tags and guards non-finite parameters in estimateModelVramMb', () => {
    const llamaFp16 = estimateModelVramMb({ parameterBillions: 7, quantization: 'llama_fp16', contextTokens: 4096 });
    const qwenBf16 = estimateModelVramMb({ parameterBillions: 7, quantization: 'qwen_bf16', contextTokens: 4096 });
    const plainFp16 = estimateModelVramMb({ parameterBillions: 7, quantization: 'fp16', contextTokens: 4096 });
    assert.equal(llamaFp16, plainFp16);
    assert.equal(qwenBf16, plainFp16);

    const nanGuarded = estimateModelVramMb({ parameterBillions: Number.NaN, quantization: 'fp16', contextTokens: Number.POSITIVE_INFINITY });
    assert.equal(nanGuarded, 512);
  });

  it('delegates loaded local models to overflow fallback when hostHealthy is false and clamps eviction VRAM', () => {
    const controller = new WorkloadAdmissionController();
    const loaded: LocalModelRuntimeStatus[] = [
      { runtime: 'ollama', modelId: 'llama3:8b', totalSizeMb: 5000, vramSizeMb: 5000, gpuResidencyRatio: 1 },
    ];
    const overloadedDecision = controller.evaluateAdmission(
      { isLocal: true, modelId: 'llama3:8b', overflowPolicy: 'overflow-cloud', overflowTargetModelId: 'gemini-2.5-flash' },
      makeSnap({ cpuUtilizationPct: 97 }),
      loaded,
    );
    assert.equal(overloadedDecision.action, 'OVERFLOW_CLOUD');
    assert.equal(overloadedDecision.overflowTargetModelId, 'gemini-2.5-flash');

    // Stale runtime model vramSizeMb (12000) exceeds GPU vramUsedMb (8000); clamped eviction must not grant impossible headroom.
    const snap = makeSnap({ gpus: [{ index: 0, name: 'RTX 4090', utilizationPct: 30, vramTotalMb: 24000, vramUsedMb: 8000 }] });
    const staleIdle: LocalModelRuntimeStatus[] = [
      { runtime: 'ollama', modelId: 'stale-idle', totalSizeMb: 12000, vramSizeMb: 12000, gpuResidencyRatio: 1 },
    ];
    const blockedLarge = controller.evaluateAdmission(
      { isLocal: true, modelId: 'huge-model', estimatedVramMb: 21000, overflowPolicy: 'auto-unload-idle' },
      snap,
      staleIdle,
    );
    assert.equal(blockedLarge.action, 'QUEUE');
  });
});
