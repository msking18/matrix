/**
 * @fileoverview Syncs Matrix's bundled skills from `resources/skills` into
 * `~/.matrix/builtin-skills` (once per target directory per process).
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUNDLED_SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'builtin-skills');
const syncedDirs = new Set<string>();

/** Copies bundled Matrix `SKILL.md` manifests into `targetBuiltinDir` if missing or updated. */
export function syncBuiltinMatrixSkills(targetBuiltinDir: string): void {
  const targetRoot = resolve(targetBuiltinDir);
  if (syncedDirs.has(targetRoot) || !existsSync(BUNDLED_SOURCE_DIR)) return;
  syncedDirs.add(targetRoot);
  try {
    for (const entry of readdirSync(BUNDLED_SOURCE_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcFile = join(BUNDLED_SOURCE_DIR, entry.name, 'SKILL.md');
      if (!existsSync(srcFile)) continue;
      const destDir = join(targetRoot, entry.name);
      const destFile = join(destDir, 'SKILL.md');
      if (existsSync(destFile)) {
        try {
          if (readFileSync(destFile, 'utf8') === readFileSync(srcFile, 'utf8')) continue;
        } catch { /* overwrite on read error */ }
      }
      mkdirSync(destDir, { recursive: true });
      copyFileSync(srcFile, destFile);
    }
  } catch { /* non-fatal if target is read-only */ }
}
