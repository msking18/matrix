import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const BIN_PATH = join(REPO_ROOT, 'apps', 'cli', 'src', 'bin.ts');

let wsDir = '';
let globalDir = '';

function runCli(args: string[], opts: { timeoutMs?: number; input?: string } = {}) {
  const res = spawnSync(
    process.execPath,
    ['--no-warnings', '--experimental-strip-types', BIN_PATH, '--cwd', wsDir, '--global-dir', globalDir, ...args],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 15_000,
      input: opts.input,
      env: { ...process.env, NO_COLOR: '1' },
    },
  );
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error,
  };
}

function parseJsonStdout(res: { status: number | null; stdout: string; stderr: string }, label: string): unknown {
  assert.equal(res.status, 0, `${label} exited with ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  const trimmed = res.stdout.trim();
  assert.ok(trimmed.length > 0, `${label} produced empty stdout`);
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    assert.fail(`${label} did not emit valid JSON: ${String(err)}\nstdout: ${trimmed}`);
  }
}

describe('MX-111: Comprehensive Matrix CLI E2E', () => {
  before(() => {
    wsDir = mkdtempSync(join(tmpdir(), 'matrix-cli-ws-'));
    globalDir = mkdtempSync(join(tmpdir(), 'matrix-cli-global-'));
    execFileSync('git', ['init'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@matrix.local'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Matrix Test'], { cwd: wsDir, stdio: 'ignore' });
    writeFileSync(join(wsDir, 'hello.ts'), 'export const greet = (name: string) => `hi ${name}`;\n', 'utf8');
    execFileSync('git', ['add', 'hello.ts'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, stdio: 'ignore' });
  });

  after(() => {
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it('1. Help & scope flag validation', () => {
    for (const flag of ['--help', '-h']) {
      const res = runCli([flag]);
      assert.equal(res.status, 0, `${flag} failed: ${res.stderr}`);
      assert.match(res.stdout, /Matrix CLI/);
      assert.match(res.stdout, /keys|models|config|blame|reconcile|daemon/);
    }

    // Missing path argument for --cwd / --db / --global-dir
    const missingArg = spawnSync(
      process.execPath,
      ['--no-warnings', '--experimental-strip-types', BIN_PATH, '--cwd'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
    );
    assert.notEqual(missingArg.status, 0);
    assert.match(missingArg.stderr + missingArg.stdout, /Missing path argument/i);

    const unknown = runCli(['definitely-not-a-command']);
    assert.notEqual(unknown.status, 0);

    const blameMissing = runCli(['blame']);
    assert.equal(blameMissing.status, 1);
    assert.match(blameMissing.stderr, /Missing required <filePath>/);

    const blameFlag = runCli(['blame', '--bad-flag']);
    assert.equal(blameFlag.status, 1);
    assert.match(blameFlag.stderr, /Unexpected flag/);
  });

  it('2. Vault keys lifecycle (list -> add -> list -> remove) without leaking secret', () => {
    const empty = parseJsonStdout(runCli(['keys', 'list', '--json']), 'keys list initial') as { keys?: unknown[] } | unknown[];
    const initKeys = Array.isArray(empty) ? empty : (empty.keys ?? []);
    assert.equal(initKeys.length, 0);

    const secret = 'sk-ant-test-secret-9876543210';
    const added = parseJsonStdout(
      runCli(['keys', 'add', 'anthropic', 'mx111-key', secret, '--json']),
      'keys add',
    ) as { id?: string; key?: { id?: string } };
    assert.ok(!JSON.stringify(added).includes(secret), 'keys add must not echo raw secret');

    const listed = parseJsonStdout(runCli(['keys', 'list', '--json']), 'keys list after add') as { keys?: Array<{ id: string; label?: string }> } | Array<{ id: string; label?: string }>;
    const rows = Array.isArray(listed) ? listed : (listed.keys ?? []);
    assert.equal(rows.length, 1);
    const keyId = rows[0]!.id;
    assert.ok(keyId);

    const removed = parseJsonStdout(runCli(['keys', 'remove', keyId, '--json']), 'keys remove');
    assert.ok(removed);

    const afterRemove = parseJsonStdout(runCli(['keys', 'list', '--json']), 'keys list after remove') as { keys?: unknown[] } | unknown[];
    const finalRows = Array.isArray(afterRemove) ? afterRemove : (afterRemove.keys ?? []);
    assert.equal(finalRows.length, 0);
  });

  it('3. Config & models commands', () => {
    const cfgAll = parseJsonStdout(runCli(['config', 'get', '--json']), 'config get');
    assert.equal(typeof cfgAll, 'object');

    const setRes = runCli(['config', 'set', 'defaultTemperature', '0.3', '--json']);
    assert.equal(setRes.status, 0, `config set failed: ${setRes.stderr}`);

    const got = parseJsonStdout(runCli(['config', 'get', 'defaultTemperature', '--json']), 'config get defaultTemperature') as { defaultTemperature?: unknown };
    assert.equal(got.defaultTemperature, 0.3);

    const models = parseJsonStdout(runCli(['models', 'list', '--json']), 'models list');
    assert.ok(Array.isArray(models) || typeof models === 'object');
  });

  it('4. Workspace, provenance, git diff & reconcile', () => {
    const nodes = parseJsonStdout(runCli(['nodes', '--json']), 'nodes');
    assert.ok(Array.isArray(nodes) || typeof nodes === 'object');

    const stats = runCli(['stats']);
    assert.equal(stats.status, 0, `stats failed: ${stats.stderr}`);

    const blame = runCli(['blame', 'hello.ts']);
    assert.equal(blame.status, 0, `blame failed: ${blame.stderr}`);
    assert.match(blame.stdout, /greet/);

    // Modify file on disk and verify diff + reconcile
    writeFileSync(join(wsDir, 'hello.ts'), 'export const greet = (name: string) => `hello ${name}`;\n', 'utf8');
    const diff = runCli(['diff']);
    assert.equal(diff.status, 0, `diff failed: ${diff.stderr}`);

    const rec = parseJsonStdout(runCli(['reconcile', '--json']), 'reconcile');
    assert.equal(typeof rec, 'object');
  });

  it('5. Integrations & extensions (memory, mcp, import, plugin, macro, automation)', () => {
    const mem = runCli(['memory', 'status', '--json']);
    assert.equal(mem.status, 0, `memory status failed: ${mem.stderr}`);

    parseJsonStdout(runCli(['mcp', 'list', '--json']), 'mcp list');
    parseJsonStdout(runCli(['import', 'list', '--json']), 'import list');
    parseJsonStdout(runCli(['plugin', 'list', '--json']), 'plugin list');
    parseJsonStdout(runCli(['macro', 'list', '--json']), 'macro list');
    parseJsonStdout(runCli(['automation', 'list', '--json']), 'automation list');
    parseJsonStdout(runCli(['automation', 'templates', '--json']), 'automation templates');
    parseJsonStdout(runCli(['automation', 'inbox', '--json']), 'automation inbox');
  });

  it('6. Control plane, proxy, completion & headless standalone run', () => {
    const psEnv = runCli(['proxy', 'env', '--shell', 'powershell']);
    assert.equal(psEnv.status, 0, `proxy env powershell failed: ${psEnv.stderr}`);
    assert.match(psEnv.stdout, /\$env:/);

    const bashEnv = runCli(['env', '--shell', 'bash']);
    assert.equal(bashEnv.status, 0, `env bash failed: ${bashEnv.stderr}`);
    assert.match(bashEnv.stdout, /export /);

    parseJsonStdout(runCli(['tokens', 'list', '--json']), 'tokens list');
    const createdTok = parseJsonStdout(
      runCli(['tokens', 'create', 'mx111-tok', '--scopes', 'workspaces:read', '--json']),
      'tokens create',
    ) as { id?: string; record?: { id?: string } };
    const tokId = createdTok.id ?? createdTok.record?.id;
    assert.ok(tokId, 'expected created token id');
    const rev = runCli(['tokens', 'revoke', tokId, '--json']);
    assert.equal(rev.status, 0, `tokens revoke failed: ${rev.stderr}`);

    parseJsonStdout(runCli(['webhooks', 'list', '--json']), 'webhooks list');
    parseJsonStdout(runCli(['daemon', 'status', '--json']), 'daemon status');

    for (const sh of ['powershell', 'bash', 'zsh']) {
      const comp = runCli(['completion', sh]);
      assert.equal(comp.status, 0, `completion ${sh} failed: ${comp.stderr}`);
      assert.ok(comp.stdout.trim().length > 20, `completion ${sh} output too short`);
    }

    // Headless standalone run without API key should fail gracefully (no unhandled crash or Unknown flag)
    const runRes = runCli(['run', '--standalone', '--output-format', 'json', '-p', 'hello']);
    assert.equal(runRes.error, undefined);
    assert.ok(!runRes.stderr.includes('Unknown flag'), `unexpected Unknown flag error: ${runRes.stderr}`);
    assert.ok(runRes.stdout.trim().length > 0 || runRes.stderr.trim().length > 0);
  });
});
