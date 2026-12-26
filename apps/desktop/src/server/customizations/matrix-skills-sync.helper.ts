/**
 * @fileoverview Syncs Matrix's bundled skills from `builtin-skills/` into
 * `~/.matrix/builtin-skills` (once per target directory per process).
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function resolveBundledSkillsDir(): string {
  const envDir = process.env.MATRIX_BUILTIN_SKILLS_DIR?.trim();
  if (envDir && existsSync(envDir)) return resolve(envDir);
  const selfDir = dirname(fileURLToPath(import.meta.url));
  const localDir = resolve(selfDir, 'builtin-skills');
  if (existsSync(localDir)) return localDir;
  const daemonDir = resolve(selfDir, '..', 'daemon', 'builtin-skills');
  return existsSync(daemonDir) ? daemonDir : localDir;
}
const syncedDirs = new Set<string>();

/** Copies bundled Matrix `SKILL.md` manifests into `targetBuiltinDir` if missing or updated. */
export function syncBuiltinMatrixSkills(targetBuiltinDir: string): void {
  const targetRoot = resolve(targetBuiltinDir);
  const sourceDir = resolveBundledSkillsDir();
  if (syncedDirs.has(targetRoot) || !existsSync(sourceDir)) return;
  syncedDirs.add(targetRoot);
  try {
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcFile = join(sourceDir, entry.name, 'SKILL.md');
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
