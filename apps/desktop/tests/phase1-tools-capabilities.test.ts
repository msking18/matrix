/** @fileoverview Phase 1 tests: edit/multi_edit/move/delete, gitignore/search, shell sandbox, vision masking, read batching, and sub-agent rules. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatMessage, NormalizedToolCall } from '../../../packages/shared-types/src/index.ts';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { executeAgentTool, rollbackFileSnapshots, type ToolExecContext } from '../src/server/turns/tools/agent-tools-executor.ts';
import { BackgroundTaskManager } from '../src/server/turns/runtime/background-task-manager.ts';
import { capShellJsonOutput } from '../src/server/turns/tools/tool-output-budget.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { buildStepWireMessages } from '../src/server/turns/context/context-compactor.helper.ts';
import { executeTurnToolCalls, isToolOk, type TargetBinding } from '../src/server/turns/turn-finalizer.helper.ts';
import { buildSubAgentContext } from '../src/server/subagents/subagent-context.helper.ts';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { DEFAULT_WORKSPACE_SETTINGS } from '../src/server/workspace/workspace-settings-store.ts';

const withTempWs = async (prefix: string, fn: (ws: string) => Promise<void> | void): Promise<void> => {
  const ws = mkdtempSync(join(tmpdir(), prefix));
  try { await fn(ws); } finally { try { rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* Windows child handle release delay */ } }
};

describe('Phase 1 Tools & Capabilities', () => {
  it('edit_file preserves literal $&/$$/$1, CRLF endings, uniqueness errors, and replaceAll', () => withTempWs('matrix-p1-edit-', async (ws) => {
    const file = join(ws, 'sample.ts');
    writeFileSync(file, 'const a = "foo";\r\nconst b = "foo";\r\n', 'utf8');
    const ctx: ToolExecContext = { mode: 'project', workspaceDir: ws, checkpointId: 'ckpt-edit-1' };
    await assert.rejects(
      () => executeAgentTool(ctx, { id: 'e1', name: 'edit_file', arguments: { filePath: 'sample.ts', oldText: '"foo"', newText: '"bar"' } }),
      /matched 2 locations|replaceAll/i,
    );
    await executeAgentTool(ctx, { id: 'e2', name: 'edit_file', arguments: { filePath: 'sample.ts', oldText: '"foo"', newText: '"$& $$ $1"', replaceAll: true } });
    assert.equal(readFileSync(file, 'utf8'), 'const a = "$& $$ $1";\r\nconst b = "$& $$ $1";\r\n');
  }));

  it('multi_edit rolls back atomically on failing hunk and succeeds on valid multi-hunk edit', () => withTempWs('matrix-p1-multi-', async (ws) => {
    const file = join(ws, 'multi.ts');
    writeFileSync(file, 'alpha\nbeta\ngamma\n', 'utf8');
    const ctx: ToolExecContext = { mode: 'project', workspaceDir: ws, checkpointId: 'ckpt-multi-1' };
    await assert.rejects(() => executeAgentTool(ctx, {
      id: 'm1', name: 'multi_edit',
      arguments: { filePath: 'multi.ts', edits: [{ oldText: 'alpha', newText: 'ALPHA' }, { oldText: 'MISSING', newText: 'NOPE' }] },
    }));
    assert.equal(readFileSync(file, 'utf8'), 'alpha\nbeta\ngamma\n');
    await executeAgentTool(ctx, {
      id: 'm2', name: 'multi_edit',
      arguments: { filePath: 'multi.ts', edits: [{ oldText: 'alpha', newText: 'ALPHA' }, { oldText: 'gamma', newText: 'GAMMA' }] },
    });
    assert.equal(readFileSync(file, 'utf8'), 'ALPHA\nbeta\nGAMMA\n');
  }));

  it('move_file and delete_file capture fail-closed snapshots restored by rollbackFileSnapshots', () => withTempWs('matrix-p1-fsops-', async (ws) => {
    writeFileSync(join(ws, 'orig.ts'), 'orig-body', 'utf8');
    writeFileSync(join(ws, 'drop.ts'), 'drop-body', 'utf8');
    const ctx: ToolExecContext = { mode: 'project', workspaceDir: ws, checkpointId: 'ckpt-fsops-1' };
    await executeAgentTool(ctx, { id: 'mv1', name: 'move_file', arguments: { sourcePath: 'orig.ts', destinationPath: 'nested/moved.ts' } });
    assert.equal(existsSync(join(ws, 'orig.ts')), false);
    assert.equal(readFileSync(join(ws, 'nested', 'moved.ts'), 'utf8'), 'orig-body');
    await executeAgentTool(ctx, { id: 'del1', name: 'delete_file', arguments: { filePath: 'drop.ts' } });
    assert.equal(existsSync(join(ws, 'drop.ts')), false);
    const rb = rollbackFileSnapshots(ws, 'ckpt-fsops-1');
    assert.ok(rb.restored >= 2 && rb.removed >= 1);
    assert.equal(readFileSync(join(ws, 'orig.ts'), 'utf8'), 'orig-body');
    assert.equal(existsSync(join(ws, 'nested', 'moved.ts')), false);
    assert.equal(readFileSync(join(ws, 'drop.ts'), 'utf8'), 'drop-body');
  }));

  it('list_files respects .gitignore/maxDepth/includeDirs and search_files supports regex + fileGlob', () => withTempWs('matrix-p1-search-', async (ws) => {
    mkdirSync(join(ws, 'ignored'), { recursive: true });
    mkdirSync(join(ws, 'src', 'deep'), { recursive: true });
    writeFileSync(join(ws, '.gitignore'), 'ignored/\n*.log\n', 'utf8');
    writeFileSync(join(ws, 'root.ts'), 'const root = 1;\n', 'utf8');
    writeFileSync(join(ws, 'debug.log'), 'alpha_000\n', 'utf8');
    writeFileSync(join(ws, 'ignored', 'secret.ts'), 'const alpha_999 = true;\n', 'utf8');
    writeFileSync(join(ws, 'src', 'a.ts'), 'export function alpha_123() {}\n', 'utf8');
    writeFileSync(join(ws, 'src', 'b.txt'), 'alpha_456\n', 'utf8');
    writeFileSync(join(ws, 'src', 'deep', 'c.ts'), 'export function alpha_789() {}\n', 'utf8');
    const ctx: ToolExecContext = { mode: 'project', workspaceDir: ws };
    const listed = (await executeAgentTool(ctx, { id: 'l1', name: 'list_files', arguments: { maxDepth: 2, includeDirs: true } })).output.split('\n');
    assert.ok(listed.includes('root.ts') && listed.includes('src/') && listed.includes('src/a.ts'));
    assert.ok(!listed.some((p) => p.includes('debug.log') || p.includes('ignored') || p.includes('deep/c.ts')));
    const searched = (await executeAgentTool(ctx, { id: 's1', name: 'search_files', arguments: { query: 'alpha_\\d+', isRegex: true, fileGlob: '*.ts' } })).output;
    assert.match(searched, /src\/a\.ts:\d+:/);
    assert.match(searched, /src\/deep\/c\.ts:\d+:/);
    assert.doesNotMatch(searched, /src\/b\.txt|ignored|debug\.log/);
  }));

  it('run_shell enforces AST block, clean env, timeout, and capShellJsonOutput bounds stdout/stderr', () => withTempWs('matrix-p1-shell-', async (ws) => {
    writeFileSync(join(ws, 'check-env.mjs'), 'process.stdout.write(process.env.OPENAI_API_KEY ? "LEAK" : "CLEAN");\n', 'utf8');
    writeFileSync(join(ws, 'sleep.mjs'), 'setTimeout(() => {}, 4000);\n', 'utf8');
    const btm = new BackgroundTaskManager();
    const ctx: ToolExecContext = { mode: 'project', workspaceDir: ws, checkpointId: 'ckpt-sh-1', backgroundTaskManager: btm, authorizeTool: async () => ({ allowed: true, approvedElevation: true }) };
    const blockedRaw = (await executeAgentTool(ctx, { id: 'sh1', name: 'run_shell', arguments: { command: 'rm -rf /' } })).output;
    const blocked = JSON.parse(blockedRaw) as { ok: boolean; blockedReason?: string; verdict?: string };
    assert.equal(blocked.ok, false);
    assert.ok(blocked.blockedReason || blocked.verdict === 'BLOCK');
    assert.equal(isToolOk('run_shell', blockedRaw), false);

    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-test-secret-phase1-strip';
    try {
      const envRes = JSON.parse((await executeAgentTool(ctx, { id: 'sh2', name: 'run_shell', arguments: { command: 'node check-env.mjs' } })).output) as { ok: boolean; stdout: string };
      assert.equal(envRes.ok, true);
      assert.equal(envRes.stdout.trim(), 'CLEAN');
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKey;
    }

    const toRes = JSON.parse((await executeAgentTool(ctx, { id: 'sh3', name: 'run_shell', arguments: { command: 'node sleep.mjs', timeoutMs: 150 } })).output) as { ok: boolean; timedOut?: boolean };
    assert.equal(toRes.ok, false);
    assert.equal(toRes.timedOut, true);

    const capped = JSON.parse(capShellJsonOutput(JSON.stringify({ ok: true, stdout: 'A'.repeat(15_000), stderr: 'E'.repeat(9_000) }), 4000)) as { stdout: string; stderr: string; truncatedChars: number };
    assert.ok(capped.stdout.length + capped.stderr.length <= 4200 && capped.truncatedChars > 0);
  }));

  it('buildAgentMessages attaches images with byte-stable system prompt and buildStepWireMessages masks after 2 steps', () => {
    const img = { kind: 'image' as const, name: 'ui.png', mimeType: 'image/png', sizeBytes: 12, contentBase64: 'iVBORw0KGgo=' };
    const m1 = buildAgentMessages({ mode: 'project', prompt: 'Inspect layout' }, []);
    const m2 = buildAgentMessages({ mode: 'project', prompt: 'Inspect layout', attachments: [img] }, []);
    assert.equal(m1[0]!.content, m2[0]!.content);
    assert.match(m1[0]!.content, /multi_edit[\s\S]*move_file[\s\S]*delete_file/);
    assert.deepEqual(m2.at(-1)!.attachments, [{ kind: 'image', name: 'ui.png', mimeType: 'image/png', contentBase64: 'iVBORw0KGgo=' }]);

    const msgs: ChatMessage[] = [
      ...m2,
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'list_files', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', toolName: 'list_files', content: 'a.ts' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'read_file', arguments: { filePath: 'a.ts' } }] },
      { role: 'tool', toolCallId: 'c2', toolName: 'read_file', content: 'const a = 1;' },
    ];
    const userMsg = buildStepWireMessages(msgs).find((m) => m.role === 'user')!;
    assert.equal(userMsg.attachments, undefined);
    assert.match(userMsg.content, /image attachment/i);
  });

  it('executeTurnToolCalls batches contiguous reads in parallel while preserving read-after-write barriers', async () => {
    const dlp = new DlpSecretFirewall(), sig = new AbortController().signal;
    const target = { scopeKey: 'project:n1', title: 't', role: 'coder', provider: 'gemini', modelId: 'gemini-2.5-pro', isTemporary: false } as TargetBinding;
    const toolCtx: ToolExecContext = { mode: 'project', workspaceSettings: { ...DEFAULT_WORKSPACE_SETTINGS, permissions: { ...DEFAULT_WORKSPACE_SETTINGS.permissions, fileRead: 'allow' } } };
    let active = 0, maxActive = 0;
    const parMsgs: ChatMessage[] = [], parResults: string[] = [];
    const parCalls: NormalizedToolCall[] = [
      { id: 'r1', name: 'read_file', arguments: { filePath: 'a.ts' } },
      { id: 'r2', name: 'read_file', arguments: { filePath: 'b.ts' } },
    ];
    await executeTurnToolCalls({
      calls: parCalls, toolCtx, target, messages: parMsgs, receipts: [], dlp, sig,
      emit: (t, p) => { if (t === 'tool_result') parResults.push(String(p.callId)); },
      executeTool: async (_c, call) => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, call.id === 'r1' ? 35 : 5)); active--; return { output: `ok:${call.id}` }; },
    });
    assert.equal(maxActive, 2);
    assert.deepEqual(parResults, ['r1', 'r2']);
    assert.deepEqual(parMsgs.map((m) => m.toolCallId), ['r1', 'r2']);

    const trace: string[] = [];
    await executeTurnToolCalls({
      calls: [{ id: 'w1', name: 'edit_file', arguments: { filePath: 'a.ts' } }, { id: 'r3', name: 'read_file', arguments: { filePath: 'a.ts' } }],
      toolCtx, target, messages: [], receipts: [], dlp, sig, emit: () => undefined,
      executeTool: async (_c, call) => { trace.push(`${call.name}:start`); if (call.name === 'edit_file') await new Promise((r) => setTimeout(r, 25)); trace.push(`${call.name}:end`); return { output: 'ok' }; },
    });
    assert.deepEqual(trace, ['edit_file:start', 'edit_file:end', 'read_file:start', 'read_file:end']);
  });

  it('buildSubAgentContext excludes all sub-agent management tools and injects bounded workspace rules', () => withTempWs('matrix-p1-sub-', (ws) => {
    const emptyHome = join(ws, '.empty-home');
    mkdirSync(emptyHome, { recursive: true });
    writeFileSync(join(ws, 'AGENTS.md'), 'SENTINEL_RULE_XYZ: Keep every file <= 200 lines.\n', 'utf8');
    const scanner = new CustomizationsScanner(ws, { homeDir: emptyHome });
    const ctx = buildSubAgentContext({
      childRole: 'coder', task: 'Refactor helper', targetFiles: ['src/a.ts'],
      parentTarget: { mode: 'project', projectId: 'p1', nodeId: 'n1', provider: 'gemini', modelId: 'gemini-2.5-pro' },
      rt: { workspaceDir: ws, scanner }, subCkptId: 'ckpt-sub-1', provider: 'gemini', modelId: 'gemini-2.5-pro', apiKeyId: null,
      signal: new AbortController().signal,
    });
    const names = new Set(ctx.tools.map((t) => t.name));
    for (const forbidden of ['spawn_subagent', 'check_subagent', 'cancel_subagent', 'revert_subagent']) assert.equal(names.has(forbidden), false);
    assert.match(ctx.messages[0]!.content, /SENTINEL_RULE_XYZ/);
    assert.ok(ctx.messages[0]!.content.length <= 6000);
  }));
});
