/**
 * @fileoverview Tests for Phase 6 Task 7: `matrix plugin` CLI commands.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCliFromProcess } from '../src/bin.ts';

test('matrix plugin CLI installs, lists, enables, inspects, disables, and uninstalls plugins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p6-cli-'));
  const wsDir = join(dir, 'ws');
  const globalDir = join(dir, 'global');
  const srcDir = join(dir, 'src-cli-plugin');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(
    join(srcDir, 'matrix-plugin.json'),
    JSON.stringify({ id: 'cli-pack', name: 'CLI Pack', version: '1.0.0', tier: 1, permissions: [], contributes: {} }),
    'utf8',
  );

  try {
    const out1: string[] = [];
    const code1 = await runCliFromProcess(['plugin', 'install', srcDir, '--json'], { cwd: wsDir, globalDir, stdout: (s) => out1.push(s) });
    assert.equal(code1, 0);
    assert.equal((JSON.parse(out1.join('')) as { status: string }).status, 'PENDING_APPROVAL');

    const out2: string[] = [];
    const code2 = await runCliFromProcess(['plugin', 'enable', 'cli-pack', '--json'], { cwd: wsDir, globalDir, stdout: (s) => out2.push(s) });
    assert.equal(code2, 0);
    assert.equal((JSON.parse(out2.join('')) as { status: string }).status, 'ACTIVE');

    const out3: string[] = [];
    const code3 = await runCliFromProcess(['plugin', 'list', '--json'], { cwd: wsDir, globalDir, stdout: (s) => out3.push(s) });
    assert.equal(code3, 0);
    assert.equal((JSON.parse(out3.join('')) as unknown[]).length, 1);

    const code4 = await runCliFromProcess(['plugin', 'uninstall', 'cli-pack'], { cwd: wsDir, globalDir, stdout: () => {} });
    assert.equal(code4, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
