/**
 * @fileoverview Unit tests verifying Quick Chat and terminal sub-agent run persistence
 * across `SubAgentManager` restarts and `dismiss()`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { LLMProviderAdapter } from '../../../packages/shared-types/src/index.ts';
import { SubAgentManager } from '../src/server/subagents/subagent-manager.ts';

function makeMockAdapter(text: string): LLMProviderAdapter {
  return {
    provider: 'gemini',
    async *chatStream() {
      yield { type: 'text', text };
      yield { type: 'done', finishReason: 'stop' };
    },
  } as unknown as LLMProviderAdapter;
}

describe('SubAgentManager persistence', () => {
  it('persists Quick Chat COMPLETED and ABORTED runs globally and reloads them across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-sub-persist-'));
    const globalPath = join(dir, 'subagent-runs.json');
    try {
      const mgr1 = new SubAgentManager();
      mgr1.setGlobalStorePath(globalPath);

      const doneRes = await mgr1.spawn({
        task: 'Summarize test output',
        role: 'reviewer',
        depth: 0,
        parentTarget: { mode: 'quick_chat', nodeId: 'imp-chat-1', provider: 'gemini', modelId: 'gemini-2.5-flash' },
        rt: null,
        emitProgress: () => undefined,
        resolveAdapter: async () => ({ adapter: makeMockAdapter('All good'), apiKeyId: null }),
        executeTool: async () => ({ output: 'ok' }),
      });
      const doneId = String(doneRes.subagentId);

      // Simulate an aborted Quick Chat run
      const abortedRes = await mgr1.spawn({
        task: 'Slow task to abort',
        role: 'coder',
        depth: 0,
        parentTarget: { mode: 'quick_chat', nodeId: 'imp-chat-1', provider: 'gemini', modelId: 'gemini-2.5-flash' },
        rt: null,
        emitProgress: () => undefined,
        resolveAdapter: async () => ({
          adapter: {
            provider: 'gemini',
            async *chatStream(_req: unknown, _key: unknown, sig: AbortSignal) {
              await new Promise<void>((_resolve, reject) => {
                if (sig.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
                sig.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
              });
            },
          } as unknown as LLMProviderAdapter,
          apiKeyId: null,
        }),
        executeTool: async () => ({ output: 'ok' }),
        background: true,
      });
      const abortedId = String(abortedRes.subagentId);
      await mgr1.cancel(abortedId);

      // Reload into a fresh manager instance (simulates Matrix restart)
      const mgr2 = new SubAgentManager();
      mgr2.setGlobalStorePath(globalPath);

      const reloadedDone = mgr2.get(doneId);
      assert.ok(reloadedDone);
      assert.equal(reloadedDone.status, 'COMPLETED');
      assert.equal(reloadedDone.summary, 'All good');

      const reloadedAborted = mgr2.get(abortedId);
      assert.ok(reloadedAborted);
      assert.equal(reloadedAborted.status, 'ABORTED');

      assert.equal(mgr2.list('imp-chat-1', false).length, 1);
      assert.equal(mgr2.list('imp-chat-1', true).length, 2);

      // Dismiss removes from disk
      assert.equal(mgr2.dismiss(doneId), true);
      const mgr3 = new SubAgentManager();
      mgr3.setGlobalStorePath(globalPath);
      assert.equal(mgr3.get(doneId), null);
      assert.ok(mgr3.get(abortedId));
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows handle lag */ }
    }
  });
});
