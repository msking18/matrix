/**
 * @fileoverview Tests for MX-138 Pillars 3 & 4: conversation export (Markdown, JSON, eval snapshot
 * with DLP scrubbing) and zero-native-addon interactive `WorkspaceConsoleService`.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  exportConversationEvalSnapshot, formatConversationJson, formatConversationMarkdown,
} from '../src/server/project/conversation-export.helper.ts';
import { WorkspaceConsoleService } from '../src/server/workspace/workspace-console.service.ts';

function withTempDir(fn: (dir: string) => void | Promise<void>): void | Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mtx-mx138-exp-'));
  const cleanup = () => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }); } catch { /* ignore transient Win handle release */ }
  };
  try {
    const res = fn(dir);
    if (res && typeof (res as Promise<void>).then === 'function') return (res as Promise<void>).finally(cleanup);
    cleanup();
  } catch (err) {
    cleanup();
    throw err;
  }
}

const waitUntil = async (pred: () => boolean, timeoutMs = 4000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for console condition');
};

describe('MX-138 Pillars 3 & 4: export & interactive Workspace Console', () => {
  it('exports Markdown, JSON, and eval snapshots with tool calls, costs, and DLP scrubbing', () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src', 'app.ts'), 'export const token = "sk-proj-1234567890abcdefghijklmnop";\n', 'utf8');
      writeFileSync(join(dir, '.env'), 'API_KEY=secret\n', 'utf8');

      const turns = [
        {
          id: 'u1', role: 'user', status: 'COMPLETED', provider: 'openai', modelId: 'gpt-4.1',
          createdAt: '2026-01-01T00:00:00.000Z', content: 'Fix app.ts with key sk-proj-1234567890abcdefghijklmnop',
          inputTokens: 100, outputTokens: 0, cachedReadTokens: 0, totalTokens: 100, costUsd: 0.001, files: ['src/app.ts', '.env'], events: [],
        },
        {
          id: 'a1', role: 'assistant', status: 'COMPLETED', provider: 'openai', modelId: 'gpt-4.1',
          createdAt: '2026-01-01T00:00:05.000Z', content: 'Updated app.ts cleanly.',
          inputTokens: 200, outputTokens: 80, cachedReadTokens: 50, totalTokens: 280, costUsd: 0.004,
          events: [
            { eventType: 'tool_start', createdAt: '2026-01-01T00:00:02.000Z', payload: { toolName: 'edit_file', arguments: { filePath: 'src/app.ts' } } },
            { eventType: 'tool_diff', createdAt: '2026-01-01T00:00:03.000Z', payload: { filePath: 'src/app.ts', diffText: '--- a/src/app.ts\n+++ b/src/app.ts\n+export const ok = true;' } },
            { eventType: 'tool_result', createdAt: '2026-01-01T00:00:03.000Z', payload: { ok: true, editedFile: 'src/app.ts' } },
          ],
        },
      ] as never;

      const input = { mode: 'project' as const, format: 'markdown' as const, id: 'n1', title: 'Fix Auth Token', phase: 'EXECUTE', provider: 'openai', modelId: 'gpt-4.1', workspaceDir: dir, turns };
      const md = formatConversationMarkdown(input);
      assert.equal(md.totals.toolCalls, 1);
      assert.equal(md.totals.totalTokens, 380);
      assert.ok(md.content?.includes('<details><summary>Tool calls (1)</summary>'));
      assert.ok(md.content?.includes('export const ok = true;'));
      assert.ok(!md.content?.includes('sk-proj-1234567890abcdefghijklmnop'));

      const js = formatConversationJson({ ...input, format: 'json' });
      const parsed = JSON.parse(js.content || '{}') as { schemaVersion: string; totals: { costUsd: number }; touchedFiles: string[] };
      assert.equal(parsed.schemaVersion, 'matrix.conversation.v1');
      assert.equal(parsed.totals.costUsd, 0.005);
      assert.ok(parsed.touchedFiles.includes('src/app.ts'));
      assert.ok(!js.content?.includes('sk-proj-1234567890abcdefghijklmnop'));

      const evalBase = join(dir, 'eval-out');
      const snap = exportConversationEvalSnapshot({ ...input, format: 'eval', evalOptions: { slug: 'fix-auth-token', difficulty: 'easy', category: 'bugfix', evalBaseDir: evalBase } });
      assert.ok(snap.savedDir);
      assert.equal(existsSync(join(snap.savedDir!, 'task.json')), true);
      assert.equal(existsSync(join(snap.savedDir!, 'snapshot.json')), true);
      assert.equal(existsSync(join(snap.savedDir!, 'hidden.test.ts')), true);
      assert.equal(existsSync(join(snap.savedDir!, 'repo', 'src', 'app.ts')), true);
      assert.equal(existsSync(join(snap.savedDir!, 'repo', '.env')), false);
      const copied = readFileSync(join(snap.savedDir!, 'repo', 'src', 'app.ts'), 'utf8');
      assert.ok(!copied.includes('sk-proj-1234567890abcdefghijklmnop'));
    });
  });

  it('extracts token totals and reasoning from turn_completed events when top-level counters are 0', () => {
    withTempDir((dir) => {
      const turns = [
        {
          id: 'a-evt', role: 'assistant', status: 'COMPLETED', provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1214',
          createdAt: '2026-12-26T07:02:33.862Z', content: 'Done.', reasoningText: 'Thinking with sk-proj-1234567890abcdefghijklmnop',
          costUsd: 0.00184912, totalTokens: 0,
          events: [
            { eventType: 'tool_start', createdAt: '2026-12-26T07:02:40.000Z', payload: { toolName: 'get_diagnostics', arguments: { filePath: 'src/a.json', pad: 'x'.repeat(420) } } },
            { eventType: 'tool_result', createdAt: '2026-12-26T07:02:41.000Z', payload: { toolName: 'get_diagnostics', ok: true } },
            {
              eventType: 'status', createdAt: '2026-12-26T07:02:50.152Z',
              payload: {
                streamEventType: 'turn_completed', inputTokens: 58954, outputTokens: 1224,
                cachedReadTokens: 46208, totalTokens: 60178, costUsd: 0.00184912,
              },
            },
          ],
        },
      ] as never;

      const input = { mode: 'project' as const, format: 'markdown' as const, id: 'n-evt', title: 'mx-138', workspaceDir: dir, turns };
      const md = formatConversationMarkdown(input);
      assert.equal(md.totals.inputTokens, 58954);
      assert.equal(md.totals.outputTokens, 1224);
      assert.equal(md.totals.cachedReadTokens, 46208);
      assert.equal(md.totals.totalTokens, 60178);
      assert.equal(md.totals.costUsd, 0.001849);
      assert.ok(md.content?.includes('...`'));
      assert.ok(md.content?.includes('  - *Result* (ok)\n'));
      assert.ok(!md.content?.includes('  - *Result* (ok):'));

      const js = JSON.parse(formatConversationJson({ ...input, format: 'json' }).content || '{}') as {
        totals: { inputTokens: number; outputTokens: number; cachedReadTokens: number; totalTokens: number; costUsd: number };
        turns: Array<{ reasoning?: string }>;
      };
      assert.equal(js.totals.inputTokens, 58954);
      assert.equal(js.totals.outputTokens, 1224);
      assert.equal(js.totals.cachedReadTokens, 46208);
      assert.equal(js.totals.totalTokens, 60178);
      assert.equal(js.totals.costUsd, 0.001849);
      assert.ok(js.turns[0].reasoning && !js.turns[0].reasoning.includes('sk-proj-1234567890abcdefghijklmnop'));

      const snap = exportConversationEvalSnapshot({ ...input, format: 'eval', evalOptions: { slug: 'evt-metrics', evalBaseDir: join(dir, 'eval-out') } });
      const snapDoc = JSON.parse(readFileSync(join(snap.savedDir!, 'snapshot.json'), 'utf8')) as {
        trajectory: { inputTokens: number; outputTokens: number; totalTokens: number; costUsd: number };
      };
      assert.equal(snapDoc.trajectory.inputTokens, 58954);
      assert.equal(snapDoc.trajectory.outputTokens, 1224);
      assert.equal(snapDoc.trajectory.totalTokens, 60178);
      assert.equal(snapDoc.trajectory.costUsd, 0.001849);
    });
  });

  it('persists cwd, records history, streams output, handles stdin, and interrupts processes', async () => {
    await withTempDir(async (dir) => {
      const sub = join(dir, 'sub');
      mkdirSync(sub, { recursive: true });
      const consoleSvc = new WorkspaceConsoleService();
      consoleSvc.setWorkspaceDir(dir);

      const cdRes = consoleSvc.exec('cd sub');
      assert.equal(cdRes.ok, true);
      assert.equal(cdRes.cwd, sub);

      consoleSvc.exec('node -e "console.log(process.cwd())"');
      await waitUntil(() => !consoleSvc.getState().running);
      const afterPwd = consoleSvc.getState();
      assert.ok(afterPwd.chunks.map((c) => c.text).join('').includes('sub'));
      assert.deepEqual(afterPwd.history.slice(-2), ['cd sub', 'node -e "console.log(process.cwd())"']);

      // Interactive stdin echo
      consoleSvc.exec('node -e "process.stdin.once(\'data\', d => { console.log(\'ECHO:\' + d.toString().trim()); process.exit(0); });"');
      await waitUntil(() => consoleSvc.getState().running);
      assert.equal(consoleSvc.writeStdin('hello-stdin').ok, true);
      await waitUntil(() => !consoleSvc.getState().running);
      assert.ok(consoleSvc.getState().chunks.map((c) => c.text).join('').includes('ECHO:hello-stdin'));

      // Interrupt long-running process
      consoleSvc.exec('node -e "setTimeout(() => {}, 30000)"');
      await waitUntil(() => consoleSvc.getState().running);
      assert.equal(consoleSvc.interrupt().interrupted, true);
      await waitUntil(() => !consoleSvc.getState().running);
      assert.ok(consoleSvc.getState().chunks.map((c) => c.text).join('').includes('interrupted'));

      const cleared = consoleSvc.clear();
      assert.equal(cleared.chunks.length, 0);
      assert.equal(cleared.cwd, sub);
      consoleSvc.dispose();
    });
  });
});
