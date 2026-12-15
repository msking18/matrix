/**
 * @fileoverview Hybrid storage helpers: idempotent `.git/info/exclude` for `.matrix/`
 * and global per-conversation scratch directories (`~/.matrix/scratch/<wsHash>/<nodeId>`).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Ensures `.matrix/` is listed in `.git/info/exclude` for local git repositories
 * without modifying tracked `.gitignore`. Safe no-op on non-git directories.
 */
export function ensureMatrixGitExcluded(workspaceDir: string): boolean {
  try {
    const gitDir = join(resolve(workspaceDir), '.git');
    if (!existsSync(gitDir) || !statSync(gitDir).isDirectory()) return false;
    const infoDir = join(gitDir, 'info');
    const excludePath = join(infoDir, 'exclude');
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    if (existing.split(/\r?\n/).some((line) => /^\s*\/?\.matrix\/?\s*$/.test(line))) {
      return false;
    }
    mkdirSync(infoDir, { recursive: true });
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    writeFileSync(excludePath, `${existing}${prefix}# Matrix local workspace state\n.matrix/\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves and ensures a global per-conversation scratch directory under
 * `~/.matrix/scratch/<workspaceHash>/<nodeId>/` so temp scripts never pollute Git.
 */
export function resolveProjectScratchDir(workspaceDir: string, nodeId: string, baseDir?: string): string {
  const wsHash = createHash('sha256').update(resolve(workspaceDir).toLowerCase()).digest('hex').slice(0, 12);
  const safeNode = String(nodeId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const root = baseDir ? resolve(baseDir) : join(homedir(), '.matrix', 'scratch');
  const dir = join(root, wsHash, safeNode);
  mkdirSync(dir, { recursive: true });
  return dir;
}
