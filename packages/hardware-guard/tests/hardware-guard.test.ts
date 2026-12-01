/**
 * @fileoverview Unit tests for `@matrix/hardware-guard` GPU/Ollama parsers,
 * VRAM estimation, workload admission decisions, and `HardwarePoller`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './hardware-guard.edge.test.ts';
import {
  HardwarePoller,
  WorkloadAdmissionController,
  detectCpuOffloadSpill,
  estimateModelVramMb,
  parseNvidiaSmiCsv,
  parseOllamaPsResponse,
  type HardwareSnapshot,
  type LocalModelRuntimeStatus,
} from '../src/index.ts';

function makeSnapshot(overrides: Partial<HardwareSnapshot> = {}): HardwareSnapshot {
  return {
    sampledAt: '2026-11-18T12:00:00.000Z',
    cpuUtilizationPct: 25,
    ramTotalMb: 32768,
    ramUsedMb: 12000,
    swapUtilizationPct: 0,
    gpus: [
      { index: 0, name: 'NVIDIA GeForce RTX 4090', utilizationPct: 30, vramTotalMb: 24576, vramUsedMb: 8000, temperatureCelsius: 58 },
    ],
    ...overrides,
  };
}

describe('gpu-parsers', () => {
  it('parses nvidia-smi CSV output with single and multi-GPU lines', () => {
    const csv = [
      '0, NVIDIA GeForce RTX 4090, 42, 10240, 24576, 61',
      '1, NVIDIA RTX A4000, 5, 512, 16384, [N/A]',
      '',
    ].join('\n');

    const gpus = parseNvidiaSmiCsv(csv);
    assert.equal(gpus.length, 2);
    assert.deepEqual(gpus[0], {
      index: 0,
      name: 'NVIDIA GeForce RTX 4090',
      utilizationPct: 42,
      vramUsedMb: 10240,
      vramTotalMb: 24576,
      temperatureCelsius: 61,
    });
    assert.equal(gpus[1]?.temperatureCelsius, undefined);
    assert.equal(gpus[1]?.vramTotalMb, 16384);
  });

  it('parses Ollama /api/ps bytes and detects CPU offload spill below 0.80', () => {
    const mb = 1024 * 1024;
    const statuses = parseOllamaPsResponse({
      models: [
        { name: 'qwen2.5-coder:7b', size: 5000 * mb, size_vram: 5000 * mb },
        { model: 'qwen2.5-coder:32b', size: 20000 * mb, size_vram: 12000 * mb },
      ],
    });

    assert.equal(statuses.length, 2);
    assert.equal(statuses[0]?.gpuResidencyRatio, 1);
    assert.equal(statuses[1]?.gpuResidencyRatio, 0.6);

    const spills = detectCpuOffloadSpill(statuses);
    assert.equal(spills.length, 1);
    assert.equal(spills[0]?.modelId, 'qwen2.5-coder:32b');
    assert.equal(spills[0]?.severity, 'warning');
    assert.match(spills[0]?.recommendedAction ?? '', /trim context or switch to cloud/i);
  });
});

describe('estimateModelVramMb', () => {
  it('scales monotonically with quantization precision, parameters, and context size', () => {
    const q4Small = estimateModelVramMb({ parameterBillions: 7, quantization: 'q4_k_m', contextTokens: 4096 });
    const q4LargeCtx = estimateModelVramMb({ parameterBillions: 7, quantization: 'q4_k_m', contextTokens: 32768 });
    const q8 = estimateModelVramMb({ parameterBillions: 7, quantization: 'q8_0', contextTokens: 4096 });
    const fp16 = estimateModelVramMb({ parameterBillions: 7, quantization: 'fp16', contextTokens: 4096 });
    const thirtyTwoB = estimateModelVramMb({ parameterBillions: 32, quantization: 'q4', contextTokens: 32768 });

    assert.ok(q4Small > 512);
    assert.ok(q4LargeCtx > q4Small);
    assert.ok(q8 > q4Small);
    assert.ok(fp16 > q8);
    assert.ok(thirtyTwoB > 18000);
  });
});

describe('WorkloadAdmissionController', () => {
  const controller = new WorkloadAdmissionController();

  it('dispatches cloud jobs when host RAM and CPU are healthy and queues under overload', () => {
    const ok = controller.evaluateAdmission(
      { isLocal: false, modelId: 'gemini-2.5-pro', overflowPolicy: 'queue' },
      makeSnapshot(),
      [],
    );
    assert.equal(ok.action, 'DISPATCH');

    const overloaded = controller.evaluateAdmission(
      { isLocal: false, modelId: 'gemini-2.5-pro', overflowPolicy: 'queue' },
      makeSnapshot({ ramUsedMb: 30000 }),
      [],
    );
    assert.equal(overloaded.action, 'QUEUE');
  });

  it('dispatches loaded local models with healthy VRAM residency and handles CPU spill', () => {
    const active: LocalModelRuntimeStatus[] = [
      { runtime: 'ollama', modelId: 'llama3:8b', totalSizeMb: 5000, vramSizeMb: 5000, gpuResidencyRatio: 1.0 },
      { runtime: 'ollama', modelId: 'llama3:70b', totalSizeMb: 40000, vramSizeMb: 20000, gpuResidencyRatio: 0.5 },
    ];

    const healthy = controller.evaluateAdmission(
      { isLocal: true, modelId: 'llama3:8b', overflowPolicy: 'queue' },
      makeSnapshot(),
      active,
    );
    assert.equal(healthy.action, 'DISPATCH');

    const spillCloud = controller.evaluateAdmission(
      { isLocal: true, modelId: 'llama3:70b', overflowPolicy: 'overflow-cloud', overflowTargetModelId: 'gemini-2.5-flash' },
      makeSnapshot(),
      active,
    );
    assert.equal(spillCloud.action, 'OVERFLOW_CLOUD');
    assert.equal(spillCloud.overflowTargetModelId, 'gemini-2.5-flash');
  });

  it('unloads idle models, overflows to cloud, or queues when unloaded local model exceeds 85% VRAM', () => {
    const snapshot = makeSnapshot({
      gpus: [{ index: 0, name: 'RTX 4090', utilizationPct: 40, vramTotalMb: 24000, vramUsedMb: 18000 }],
    });
    const active: LocalModelRuntimeStatus[] = [
      { runtime: 'ollama', modelId: 'idle-small', totalSizeMb: 4000, vramSizeMb: 4000, gpuResidencyRatio: 1 },
      { runtime: 'ollama', modelId: 'idle-large', totalSizeMb: 10000, vramSizeMb: 10000, gpuResidencyRatio: 1 },
      { runtime: 'ollama', modelId: 'busy-model', totalSizeMb: 4000, vramSizeMb: 4000, gpuResidencyRatio: 1 },
    ];

    const unload = controller.evaluateAdmission(
      { isLocal: true, modelId: 'qwen:14b', estimatedVramMb: 10000, overflowPolicy: 'auto-unload-idle', busyModelIds: ['busy-model'] },
      snapshot,
      active,
    );
    assert.equal(unload.action, 'UNLOAD_IDLE_AND_DISPATCH');
    assert.deepEqual(unload.modelsToUnload, ['idle-large']);

    const cloud = controller.evaluateAdmission(
      { isLocal: true, modelId: 'qwen:32b', estimatedVramMb: 19000, overflowPolicy: 'overflow-cloud', overflowTargetModelId: 'claude-sonnet-4-5' },
      snapshot,
      active,
    );
    assert.equal(cloud.action, 'OVERFLOW_CLOUD');
    assert.equal(cloud.overflowTargetModelId, 'claude-sonnet-4-5');

    const queued = controller.evaluateAdmission(
      { isLocal: true, modelId: 'qwen:14b', estimatedVramMb: 10000, overflowPolicy: 'queue' },
      snapshot,
      active,
    );
    assert.equal(queued.action, 'QUEUE');
  });
});

describe('HardwarePoller', () => {
  it('samples OS CPU/RAM alongside injectable GPU and local runtime probes', async () => {
    const poller = new HardwarePoller({
      gpuProbe: async () => [{ index: 0, name: 'Mock GPU', utilizationPct: 12, vramTotalMb: 16384, vramUsedMb: 2048 }],
      localRuntimeProbe: async () => [
        { runtime: 'ollama', modelId: 'llama3:8b', totalSizeMb: 4800, vramSizeMb: 4800, gpuResidencyRatio: 1 },
      ],
    });

    const snap = await poller.sampleOnce();
    assert.ok(snap.ramTotalMb > 0);
    assert.ok(snap.cpuUtilizationPct >= 0 && snap.cpuUtilizationPct <= 100);
    assert.equal(snap.gpus.length, 1);
    assert.equal(poller.getLatestLocalModels().length, 1);

    await new Promise<void>((resolve) => {
      poller.start(50, (tickSnapshot) => {
        assert.ok(tickSnapshot.sampledAt.length > 0);
        poller.stop();
        resolve();
      });
    });
  });
});
