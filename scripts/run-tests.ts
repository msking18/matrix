/**
 * @fileoverview Deterministic recursive test runner for Matrix. Discovers all
 * `*.test.ts` files under `packages/`, `apps/`, and `tests/` and executes them
 * via Node.js native test runner with `--experimental-strip-types`.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCAN_ROOTS = ['packages', 'apps', 'tests'] as const;
const EXCLUDED_DIRS = new Set(['node_modules', '.git', '.matrix', 'dist', 'build']);

function collectTests(dir: string, absRoot: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTests(full, absRoot, out);
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      out.push(relative(absRoot, full).replace(/\\/g, '/'));
    }
  }
}

/** Recursively discovers and deterministically sorts all `*.test.ts` files. */
export function discoverTestFiles(rootDir = process.cwd()): string[] {
  const absRoot = resolve(rootDir);
  const files: string[] = [];
  for (const root of SCAN_ROOTS) {
    collectTests(join(absRoot, root), absRoot, files);
  }
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return files;
}

const isEntrypoint = process.argv[1]
  ? resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
  : false;

if (isEntrypoint) {
  const files = discoverTestFiles(process.cwd());
  if (files.length === 0) {
    console.error('No *.test.ts files discovered under packages/, apps/, or tests/.');
    process.exit(1);
  }
  const agMemoryTempDir = process.env.AG_MEMORY_DATA_DIR ? null : mkdtempSync(join(tmpdir(), 'matrix-test-ag-memory-'));
  try {
    const testEnv: NodeJS.ProcessEnv = {
      ...process.env,
      MATRIX_VAULT_KEY_BACKEND: process.env.MATRIX_VAULT_KEY_BACKEND ?? 'file-fallback',
      ...(agMemoryTempDir ? { AG_MEMORY_DATA_DIR: agMemoryTempDir } : {}),
    };
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', ...files], {
      stdio: 'inherit',
      env: testEnv,
    });
    if (result.error) {
      console.error(result.error.message);
      process.exit(1);
    }
    process.exit(result.status ?? (result.signal ? 1 : 0));
  } finally {
    if (agMemoryTempDir) {
      try { rmSync(agMemoryTempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}
