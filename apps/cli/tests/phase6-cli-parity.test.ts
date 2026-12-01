/**
 * @fileoverview Phase 6D CLI parity integration tests covering prompt `@mention` parsing,
 * headless `-p` JSON/NDJSON/DAG continuity, Global Vault vs explicit `--db` key routing,
 * parity subcommands, interactive `chat` REPL slash commands, and unknown subcommands.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parsePromptMentions } from '../../../packages/agent-runtime/src/index.ts';
import type { FetchLike } from '../../../packages/llm-gateway/src/index.ts';
import { MatrixDatabase, TurnsRepository, applyMigrations } from '../../../packages/storage/src/index.ts';
import { runCliFromProcess, type CliIo } from '../src/index.ts';

function makeOpenAiSseFetch(replyText: string, seenBodies?: Array<Record<string, unknown>>): FetchLike {
  return async (_url, init) => {
    if (seenBodies && typeof init?.body === 'string') seenBodies.push(JSON.parse(init.body) as Record<string, unknown>);
    const sse = [
      `data: ${JSON.stringify({ id: 'chatcmpl-test', model: 'gpt-4o-mini', choices: [{ delta: { content: replyText.slice(0, 6) }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: 'chatcmpl-test', model: 'gpt-4o-mini', choices: [{ delta: { content: replyText.slice(6) }, finish_reason: 'stop' }] })}`,
      `data: ${JSON.stringify({ id: 'chatcmpl-test', model: 'gpt-4o-mini', choices: [], usage: { prompt_tokens: 24, completion_tokens: 12, total_tokens: 36 } })}`,
      'data: [DONE]',
      '',
    ].join('\n\n');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

async function runCli(argv: string[], io: CliIo): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '', stderr = '';
  const code = await runCliFromProcess(argv, { ...io, stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; } });
  return { code, stdout, stderr };
}

describe('Phase 6D: Matrix CLI Parity Suite', () => {
  let rootDir = '', workspaceDir = '', globalDir = '';

  before(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'matrix-cli-6d-'));
    workspaceDir = join(rootDir, 'workspace');
    globalDir = join(rootDir, 'global');
    mkdirSync(join(workspaceDir, 'src', 'utils'), { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'src', 'app.ts'), 'export const answer = 42;\n', 'utf8');
    writeFileSync(join(workspaceDir, 'README.md'), '# Matrix CLI Test\n', 'utf8');
  });

  after(() => { if (rootDir) rmSync(rootDir, { recursive: true, force: true }); });

  it('Test 1: parsePromptMentions parses @file, @folder/, @skill:, @mcp:, ignores emails, and classifies disk paths', () => {
    const prompt = 'Contact dev@example.com then inspect @src/app.ts, @src/utils, @docs/, @skill:code-review, @mcp:github, and @README.md.';
    const parsed = parsePromptMentions(prompt, workspaceDir);
    assert.deepEqual(parsed.filePaths, ['src/app.ts', 'README.md']);
    assert.deepEqual(parsed.folderPaths, ['src/utils', 'docs']);
    assert.deepEqual(parsed.skillNames, ['code-review']);
    assert.deepEqual(parsed.mcpServerIds, ['github']);
    assert.equal(parsed.filePaths.some((p) => p.includes('example.com')), false);
  });

  it('Test 2: headless -p executes json, stream-json, piped stdin + --continue, and --fork into .matrix/matrix.db', async () => {
    const seed = await runCli(['keys', 'add', 'openai', 'Test OpenAI', '--stdin'], { cwd: workspaceDir, globalDir, stdinText: 'sk-test-openai-9876\n' });
    assert.equal(seed.code, 0, seed.stderr);

    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchFn = makeOpenAiSseFetch('Matrix CLI OK', seenBodies);
    const common = ['--provider', 'openai', '--model', 'gpt-4o-mini', '--no-confidence-gate'];

    const jsonRes = await runCli(['-p', 'Summarize src/app.ts', ...common, '--output-format', 'json'], { cwd: workspaceDir, globalDir, fetchFn });
    assert.equal(jsonRes.code, 0, jsonRes.stderr);
    const jsonPayload = JSON.parse(jsonRes.stdout) as { ok: boolean; nodeId: string; turnId: string; content: string };
    assert.equal(jsonPayload.ok, true);
    assert.ok(jsonPayload.nodeId && jsonPayload.turnId);
    assert.equal(jsonPayload.content, 'Matrix CLI OK');

    const contRes = await runCli(['-p', 'Continue with piped input', '--continue', ...common, '--output-format', 'json'], { cwd: workspaceDir, globalDir, stdinText: 'const pipedValue = 99;', fetchFn });
    assert.equal(contRes.code, 0, contRes.stderr);
    const contPayload = JSON.parse(contRes.stdout) as { ok: boolean; nodeId: string };
    assert.equal(contPayload.ok, true);
    assert.equal(contPayload.nodeId, jsonPayload.nodeId);
    assert.ok(seenBodies.at(-1) && JSON.stringify(seenBodies.at(-1)).includes('const pipedValue = 99;'));

    const forkRes = await runCli(['-p', 'Fork branch', '--fork', jsonPayload.nodeId, ...common, '--output-format', 'json'], { cwd: workspaceDir, globalDir, fetchFn });
    assert.equal(forkRes.code, 0, forkRes.stderr);
    const forkPayload = JSON.parse(forkRes.stdout) as { ok: boolean; nodeId: string };
    assert.equal(forkPayload.ok, true);
    assert.notEqual(forkPayload.nodeId, jsonPayload.nodeId);

    const streamRes = await runCli(['-p', 'Stream reply', ...common, '--output-format', 'stream-json'], { cwd: workspaceDir, globalDir, fetchFn });
    assert.equal(streamRes.code, 0, streamRes.stderr);
    const types = new Set(streamRes.stdout.trim().split(/\r?\n/).map((line) => (JSON.parse(line) as { eventType: string }).eventType));
    assert.ok(types.has('turn_started') && types.has('assistant_delta') && types.has('turn_completed'));

    const db = new MatrixDatabase(join(workspaceDir, '.matrix', 'matrix.db'));
    try {
      applyMigrations(db);
      const turns = new TurnsRepository(db).listNodeTranscript(jsonPayload.nodeId);
      assert.ok(turns.some((t) => t.role === 'assistant' && t.content === 'Matrix CLI OK'));
      assert.ok(turns.filter((t) => t.role === 'user').length >= 2);
      const edges = db.raw.prepare('SELECT source_node_id, target_node_id FROM conversation_edges').all() as Array<{ source_node_id: string; target_node_id: string }>;
      assert.ok(edges.some((e) => e.source_node_id === jsonPayload.nodeId && e.target_node_id === forkPayload.nodeId));
    } finally { db.close(); }
  });

  it('Test 3: keys add --stdin/list/remove default to globalDir while explicit --db isolates keys', async () => {
    const gAdd = await runCli(['keys', 'add', 'anthropic', 'Global Claude', '--stdin', '--json'], { cwd: workspaceDir, globalDir, stdinText: 'sk-ant-global-1111' });
    assert.equal(gAdd.code, 0, gAdd.stderr);
    const added = JSON.parse(gAdd.stdout) as { id: string; keyHint: string };
    assert.equal(added.keyHint, '...1111');

    const customDb = join(rootDir, 'isolated.db');
    const isoAdd = await runCli(['--db', customDb, 'keys', 'add', 'gemini', 'Isolated Gemini', 'sk-gem-local-2222'], { cwd: workspaceDir, globalDir });
    assert.equal(isoAdd.code, 0, isoAdd.stderr);

    const gList = await runCli(['keys', 'list'], { cwd: workspaceDir, globalDir });
    assert.equal(gList.code, 0);
    assert.match(gList.stdout, /Global Claude/);
    assert.equal(gList.stdout.includes('Isolated Gemini'), false);

    const isoList = await runCli(['--db', customDb, 'keys', 'list'], { cwd: workspaceDir, globalDir });
    assert.equal(isoList.code, 0);
    assert.match(isoList.stdout, /Isolated Gemini/);
    assert.equal(isoList.stdout.includes('Global Claude'), false);

    const gRm = await runCli(['keys', 'remove', added.id], { cwd: workspaceDir, globalDir });
    assert.equal(gRm.code, 0, gRm.stderr);
    assert.match(gRm.stdout, new RegExp(added.id));
  });

  it('Test 4: parity commands models/mcp/config/nodes/reconcile/import/proxy/completion succeed with exit 0', async () => {
    const io: CliIo = { cwd: workspaceDir, globalDir };
    const checks: Array<[string[], RegExp]> = [
      [['models', 'list'], /Matrix Models/],
      [['mcp', 'list'], /Matrix MCP Servers/],
      [['config', 'set', 'maxAgentSteps', '30'], /Updated maxAgentSteps = 30/],
      [['config', 'get', 'maxAgentSteps'], /^30\s*$/],
      [['nodes'], /Matrix DAG Nodes/],
      [['reconcile'], /Reconciled provenance:/],
      [['import', 'list'], /External Conversations/],
      [['proxy', 'env', '--shell', 'bash'], /export OPENAI_BASE_URL=/],
      [['env', '--shell', 'powershell'], /\$env:OPENAI_BASE_URL/],
      [['completion', 'powershell'], /Register-ArgumentCompleter/],
      [['completion', 'bash'], /_matrix_completions/],
      [['completion', 'zsh'], /#compdef matrix/],
    ];
    for (const [args, pattern] of checks) {
      const res = await runCli(args, io);
      assert.equal(res.code, 0, `${args.join(' ')} failed: ${res.stderr}`);
      assert.match(res.stdout, pattern);
    }
  });

  it('Test 5: interactive REPL chat handles /help, /permissions autonomous, /nodes, and /exit', async () => {
    const inputs = ['/help', '/permissions autonomous', '/nodes', '/exit'];
    let idx = 0;
    const res = await runCli(['chat'], { cwd: workspaceDir, globalDir, promptLine: async () => inputs[idx++] ?? null });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Matrix REPL Commands:/);
    assert.match(res.stdout, /Permissions set to: autonomous/);
    assert.match(res.stdout, /\*/);
  });

  it('Test 6: unknown subcommand exits with code 2 and stderr matching /Unknown subcommand/', async () => {
    const res = await runCli(['bogus'], { cwd: workspaceDir, globalDir });
    assert.equal(res.code, 2);
    assert.match(res.stderr, /Unknown subcommand/);
  });
});
