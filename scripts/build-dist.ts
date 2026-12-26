/**
 * @fileoverview Production build pipeline compiling Matrix Electron main, persistent daemon,
 * Tier 2 plugin worker, and CLI into standalone ESM bundles under `dist/` via `esbuild`.
 */
import { build } from 'esbuild';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MATRIX_CMD_SHIM = `@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "BUNDLED_NODE=%SCRIPT_DIR%..\\..\\runtime\\node.exe"
if exist "%BUNDLED_NODE%" (
  "%BUNDLED_NODE%" "%SCRIPT_DIR%bin.mjs" %*
  exit /b %ERRORLEVEL%
)
node "%SCRIPT_DIR%bin.mjs" %*
`;

const MATRIX_SH_SHIM = `#!/usr/bin/env sh
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
BUNDLED_NODE="$SCRIPT_DIR/../../runtime/node"
if [ -x "$BUNDLED_NODE" ]; then
  exec "$BUNDLED_NODE" "$SCRIPT_DIR/bin.mjs" "$@"
fi
exec node "$SCRIPT_DIR/bin.mjs" "$@"
`;

/** Builds all Matrix runtime bundles and copies static assets into `<rootDir>/dist/`. */
export async function buildDist(rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')): Promise<{
  distDir: string;
  artifacts: string[];
}> {
  const absRoot = resolve(rootDir);
  const distDir = join(absRoot, 'dist');
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(join(distDir, 'electron'), { recursive: true });
  mkdirSync(join(distDir, 'daemon'), { recursive: true });
  mkdirSync(join(distDir, 'cli'), { recursive: true });

  const common = {
    bundle: true,
    platform: 'node' as const,
    format: 'esm' as const,
    target: 'node24',
    sourcemap: true,
    logLevel: 'warning' as const,
    external: ['electron', 'node:*'],
  };

  await Promise.all([
    build({
      ...common,
      entryPoints: [join(absRoot, 'apps', 'desktop', 'src', 'main', 'electron-main.mjs')],
      outfile: join(distDir, 'electron', 'electron-main.mjs'),
    }),
    build({
      ...common,
      entryPoints: [join(absRoot, 'apps', 'desktop', 'src', 'server', 'daemon', 'matrix-daemon.ts')],
      outfile: join(distDir, 'daemon', 'matrix-daemon.mjs'),
    }),
    build({
      ...common,
      entryPoints: [join(absRoot, 'apps', 'desktop', 'src', 'server', 'plugins', 'plugin-worker-runner.ts')],
      outfile: join(distDir, 'daemon', 'plugin-worker-runner.mjs'),
    }),
    build({
      ...common,
      entryPoints: [join(absRoot, 'apps', 'cli', 'src', 'bin.ts')],
      outfile: join(distDir, 'cli', 'bin.mjs'),
      banner: { js: '#!/usr/bin/env node' },
    }),
  ]);

  const preloadSrc = join(absRoot, 'apps', 'desktop', 'src', 'preload', 'electron-preload.cjs');
  copyFileSync(preloadSrc, join(distDir, 'electron', 'electron-preload.cjs'));

  const skillsSrc = join(absRoot, 'apps', 'desktop', 'src', 'server', 'customizations', 'builtin-skills');
  if (existsSync(skillsSrc)) {
    cpSync(skillsSrc, join(distDir, 'daemon', 'builtin-skills'), { recursive: true });
  }

  const uiSrc = join(absRoot, 'apps', 'desktop', 'src', 'ui');
  cpSync(uiSrc, join(distDir, 'ui'), { recursive: true });

  const winShim = join(distDir, 'cli', 'matrix.cmd');
  const shShim = join(distDir, 'cli', 'matrix');
  writeFileSync(winShim, MATRIX_CMD_SHIM.replace(/\n/g, '\r\n'), 'utf8');
  writeFileSync(shShim, MATRIX_SH_SHIM, 'utf8');
  try { chmodSync(shShim, 0o755); } catch { /* ignore on win32 */ }
  try { chmodSync(join(distDir, 'cli', 'bin.mjs'), 0o755); } catch { /* ignore on win32 */ }

  return {
    distDir,
    artifacts: [
      'electron/electron-main.mjs',
      'electron/electron-preload.cjs',
      'daemon/matrix-daemon.mjs',
      'daemon/plugin-worker-runner.mjs',
      'daemon/builtin-skills',
      'cli/bin.mjs',
      'cli/matrix.cmd',
      'cli/matrix',
      'ui/index.html',
    ],
  };
}

const isEntrypoint = process.argv[1] ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href : false;
if (isEntrypoint) {
  buildDist().then(({ distDir, artifacts }) => {
    console.log(`Built Matrix dist at ${distDir} (${artifacts.length} outputs)`);
  }).catch((err) => {
    console.error('[build-dist] Failed:', err);
    process.exit(1);
  });
}
