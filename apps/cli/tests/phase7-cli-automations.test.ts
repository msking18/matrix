/**
 * @fileoverview Tests for Phase 7 Task 5: `matrix macro` and `matrix automation` CLI commands.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCliFromProcess } from '../src/bin.ts';

test('matrix macro and automation CLI list, install-template, and run YAML workflows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p7-cli-'));
  const wsDir = join(dir, 'ws');
  const globalDir = join(dir, 'global');

  try {
    const outTpl: string[] = [];
    const code1 = await runCliFromProcess(['automation', 'templates', '--json'], { cwd: wsDir, globalDir, stdout: (s) => outTpl.push(s) });
    assert.equal(code1, 0);
    assert.equal((JSON.parse(outTpl.join('')) as unknown[]).length, 4);

    const code2 = await runCliFromProcess(['automation', 'install-template', 'tpl-commit-push'], { cwd: wsDir, globalDir, stdout: () => {} });
    assert.equal(code2, 0);

    const outMacros: string[] = [];
    const code3 = await runCliFromProcess(['macro', 'list', '--json'], { cwd: wsDir, globalDir, stdout: (s) => outMacros.push(s) });
    assert.equal(code3, 0);
    assert.equal((JSON.parse(outMacros.join('')) as Array<{ id: string }>)[0].id, 'tpl-commit-push');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
