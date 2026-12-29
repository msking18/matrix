/** @fileoverview Regression tests for local runtime placeholder suppression and stale model reconciliation. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { listAvailableModels } from '../src/server/registry/model-discovery.helper.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

async function withTempControlPlane(fn: (cp: Awaited<ReturnType<typeof bootstrapWorkspaceControlPlane>>) => Promise<void>): Promise<void> {
  const ws = mkdtempSync(path.join(os.tmpdir(), 'matrix-local-routing-'));
  const globalDb = path.join(ws, '.matrix', 'global-test.db');
  const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: ws, globalDbPath: globalDb });
  try {
    const rt = cp.resolveRuntime();
    await cp.router.handle('vault:storeKey', {
      id: 'key-gemini-test',
      provider: 'gemini',
      label: 'Gemini Test',
      plaintextKey: 'sk-test-gemini-placeholder',
    });
    rt.keysRepo.upsertDiscoveredModel({
      id: 'disc-gemini-flash',
      apiKeyId: 'key-gemini-test',
      provider: 'gemini',
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      contextWindow: 1048576,
      supportsTools: true,
      supportsThinking: true,
      supportsCaching: true,
      supportsVision: true,
      isLoadedInVram: false,
      inputCostPer1mUsd: 0.3,
      outputCostPer1mUsd: 2.5,
      cachedReadCostPer1mUsd: 0.03,
      isVisible: true,
      lastDiscoveredAt: new Date().toISOString(),
    });
    await fn(cp);
  } finally {
    cp.close();
    rmSync(ws, { recursive: true, force: true });
  }
}

describe('Local model placeholder suppression & stale model reconciliation', () => {
  it('omits offline local runtime placeholders when a cloud key is configured', async () => {
    await withTempControlPlane(async (cp) => {
      const rt = cp.resolveRuntime();
      const available = await listAvailableModels(rt.keysRepo, 'http://127.0.0.1:1', { modelThinkingDefaults: {} });
      assert.equal(available.some((m) => m.provider === 'gemini' && m.modelId === 'gemini-2.5-flash'), true);
      for (const local of ['ollama', 'lm-studio', 'llama-cpp', 'vllm']) {
        assert.equal(available.some((m) => m.provider === local), false, `expected no placeholder for ${local}`);
      }
    });
  });

  it('includes live Ollama models without injecting unconfigured local placeholders', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:14b' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await withTempControlPlane(async (cp) => {
        const rt = cp.resolveRuntime();
        const available = await listAvailableModels(rt.keysRepo, `http://127.0.0.1:${port}`, { modelThinkingDefaults: {} });
        assert.equal(available.some((m) => m.provider === 'ollama' && m.modelId === 'qwen2.5-coder:14b'), true);
        for (const other of ['lm-studio', 'llama-cpp', 'vllm']) {
          assert.equal(available.some((m) => m.provider === other), false, `expected no placeholder for ${other}`);
        }
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('reconciles stale quickChat:create provider/model against active Vault keys', async () => {
    await withTempControlPlane(async (cp) => {
      const res = await cp.router.handle('quickChat:create', {
        provider: 'openrouter',
        modelId: 'minimax/minimax-m4',
      });
      assert.equal(res.conversation.provider, 'gemini');
      assert.equal(res.conversation.modelId, 'gemini-2.5-flash');
    });
  });
});
