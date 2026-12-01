/**
 * @fileoverview End-to-end tests for the runnable Matrix CLI (`runCliFromProcess`)
 * and live host hardware / local inference probes (`nvidia-smi`, Ollama `/api/ps`).
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runCliFromProcess } from '../../apps/cli/src/index.ts';
import { createLiveNvidiaSmiProbe, createLiveOllamaPsProbe, sampleLiveHostHardware } from '../../packages/hardware-guard/src/index.ts';
import type { ProvenanceSpanRecord } from '../../packages/shared-types/src/index.ts';
import { MatrixDatabase, ProvenanceRepository, applyMigrations } from '../../packages/storage/src/index.ts';

async function invokeCli(argv: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCliFromProcess(argv, {
    cwd, stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; },
    env: { MATRIX_VAULT_PASSPHRASE: 'e2e-test-passphrase' },
  });
  return { code, stdout, stderr };
}

describe('Phase 9B: Live CLI & Hardware Probes E2E Suite', () => {
  let workspaceDir = '';
  let dbPath = '';

  before(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'matrix-e2e-9b-'));
    dbPath = join(workspaceDir, '.matrix', 'matrix.db');
    mkdirSync(join(workspaceDir, '.matrix'), { recursive: true });
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    writeFileSync(join(workspaceDir, 'src', 'app.ts'), 'export function boot(): string {\n  return "matrix";\n}\n', 'utf8');
  });

  after(() => {
    if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('prints usage and supported commands on --help with exit code 0', async () => {
    const res = await invokeCli(['--help'], workspaceDir);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /Usage:/);
    assert.match(res.stdout, /stats/);
    assert.match(res.stdout, /blame <filePath>/);
    assert.match(res.stdout, /keys list/);
    assert.match(res.stdout, /keys add/);
  });

  it('seals and lists API keys via keys add / keys list without leaking plaintext', async () => {
    const secret = 'sk-e2e-secret-value-4321';
    const addRes = await invokeCli(['--db', dbPath, 'keys', 'add', 'gemini', 'E2E Key', secret], workspaceDir);
    assert.equal(addRes.code, 0);
    assert.equal(addRes.stderr, '');
    assert.match(addRes.stdout, /\.\.\.4321/);
    assert.equal(addRes.stdout.includes(secret), false);

    const listRes = await invokeCli(['--db', dbPath, 'keys', 'list'], workspaceDir);
    assert.equal(listRes.code, 0);
    assert.equal(listRes.stderr, '');
    assert.match(listRes.stdout, /E2E Key/);
    assert.match(listRes.stdout, /\.\.\.4321/);
    assert.equal(listRes.stdout.includes(secret), false);
  });

  it('renders attribution stats and line-by-line blame for seeded provenance spans', async () => {
    const db = new MatrixDatabase(dbPath);
    try {
      applyMigrations(db);
      const span: ProvenanceSpanRecord = {
        id: 'span-e2e-1', projectId: 'proj-e2e',
        conversationNodeId: 'node-e2e-1', turnId: 'turn-1', filePath: 'src/app.ts',
        startLine: 1, endLine: 3, astSymbolPath: 'boot',
        lineContentHashes: ['h1', 'h2', 'h3'], authorType: 'LLM',
        provider: 'gemini', requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro',
        upstreamProvider: null, apiKeyId: null, memoryNodeIds: ['adr-1'],
        costUsd: 0.0125, status: 'COMMITTED', vcsRevisionId: 'rev-1', createdAt: new Date().toISOString(),
      };
      new ProvenanceRepository(db).insertSpan(span);
    } finally { db.close(); }

    const statsRes = await invokeCli(['--db', dbPath, 'stats'], workspaceDir);
    assert.equal(statsRes.code, 0);
    assert.match(statsRes.stdout, /Matrix Stats — Project: proj-e2e/);
    assert.match(statsRes.stdout, /Total Tracked Lines: 3/);
    assert.match(statsRes.stdout, /gemini-2\.5-pro/);

    const blameRes = await invokeCli(['--db', dbPath, 'blame', 'src/app.ts'], workspaceDir);
    assert.equal(blameRes.code, 0);
    assert.match(blameRes.stdout, /File: src\/app\.ts \(3 lines\)/);
    assert.match(blameRes.stdout, /gemini-2\.5-pro/);
    assert.match(blameRes.stdout, /\$0\.0125/);
    assert.match(blameRes.stdout, /boot/);
  });

  it('exits with code 2 and clean stderr warning on unknown subcommand', async () => {
    const res = await invokeCli(['--db', dbPath, 'nonexistent-cmd'], workspaceDir);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /Unknown subcommand "nonexistent-cmd"/);
  });

  it('parses multi-line nvidia-smi CSV and falls back to [] when unavailable', async () => {
    const csvProbe = createLiveNvidiaSmiProbe({
      execFileFn: async () => ({ stdout: '0, NVIDIA GeForce RTX 4090, 42, 8192, 24576, 61\n1, NVIDIA RTX A5000, 10, 1024, 24576, 48\n' }),
    });
    const gpus = await csvProbe();
    assert.equal(gpus.length, 2);
    assert.equal(gpus[0].name, 'NVIDIA GeForce RTX 4090');
    assert.equal(gpus[0].vramUsedMb, 8192);
    assert.equal(gpus[1].temperatureCelsius, 48);
    const failProbe = createLiveNvidiaSmiProbe({ execFileFn: async () => { throw new Error('nvidia-smi not found'); } });
    assert.deepEqual(await failProbe(), []);
  });

  it('queries Ollama /api/ps, unloads via keep_alive: 0, and handles offline fallback', async () => {
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    const ollamaProbe = createLiveOllamaPsProbe({
      baseUrl: 'http://127.0.0.1:11434',
      fetchFn: async (input, init) => {
        const url = String(input);
        requests.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
        if (url.endsWith('/api/ps')) {
          return new Response(JSON.stringify({
            models: [{ name: 'qwen2.5-coder:14b', model: 'qwen2.5-coder:14b', size: 10 * 1024 * 1024 * 1024, size_vram: 9 * 1024 * 1024 * 1024 }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ done: true }), { status: 200 });
      },
    });

    const loaded = await ollamaProbe();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].modelId, 'qwen2.5-coder:14b');
    assert.equal(loaded[0].runtime, 'ollama');
    assert.equal(loaded[0].gpuResidencyRatio, 0.9);

    const unloaded = await ollamaProbe.unloadModel('qwen2.5-coder:14b');
    assert.equal(unloaded, true);
    const unloadReq = requests.find((r) => r.url.endsWith('/api/generate'));
    assert.ok(unloadReq);
    assert.equal(unloadReq.method, 'POST');
    assert.deepEqual(JSON.parse(unloadReq.body ?? '{}'), { model: 'qwen2.5-coder:14b', keep_alive: 0 });

    const offlineProbe = createLiveOllamaPsProbe({
      fetchFn: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.deepEqual(await offlineProbe(), []);
    assert.equal(await offlineProbe.unloadModel('qwen2.5-coder:14b'), false);
  });

  it('samples live host hardware via both default non-throwing call and injected probes', async () => {
    const liveSnap = await sampleLiveHostHardware();
    assert.ok(liveSnap.ramTotalMb > 0);
    assert.ok(Number.isFinite(liveSnap.cpuUtilizationPct));
    assert.ok(Array.isArray(liveSnap.gpus));

    const injectedSnap = await sampleLiveHostHardware({
      nvidiaProbe: createLiveNvidiaSmiProbe({ execFileFn: async () => '0, Test GPU, 25, 2048, 8192, 55\n' }),
      runtimeProbe: createLiveOllamaPsProbe({
        fetchFn: async () => new Response(JSON.stringify({ models: [{ name: 'llama3:8b', size: 4096, size_vram: 4096 }] }), { status: 200 }),
      }),
      swapProbe: () => 5,
    });
    assert.ok(injectedSnap.ramTotalMb > 0);
    assert.equal(injectedSnap.swapUtilizationPct, 5);
    assert.equal(injectedSnap.gpus[0]?.name, 'Test GPU');
  });
});
