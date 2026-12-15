/**
 * @fileoverview Workspace write-containment guard and pre-turn file-tree checkpointer
 * implementing ADR D11's atomic snapshot and rollback guarantees.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isProtectedPathOrCommand, isProtectedWorkspacePath } from '../../security-vault/src/index.ts';
import { isSafeCheckpointId, readCasBlob, writeCasBlob } from './checkpoint-cas.helper.ts';
import { createGitignoreMatcher, type GitignoreMatcher } from './gitignore.ts';

/** Result returned after capturing a pre-turn workspace checkpoint. */
export interface CheckpointSummary { checkpointId: string; treeHash: string; fileCount: number; }

/** Result returned after rolling back a workspace to a captured checkpoint. */
export interface RollbackSummary { restoredFiles: number; removedFiles: number; }

interface ManifestFileEntry { path: string; sha256: string; }
interface CheckpointManifest { version?: number; checkpointId: string; treeHash: string; createdAt?: string; files: ManifestFileEntry[]; }

const IGNORED_DIRS = new Set(['.git', '.matrix', 'node_modules']);

function validateTurnOrCheckpointId(id: string): string {
  if (!isSafeCheckpointId(id)) throw new Error(`Invalid checkpoint identifier: "${id}"`);
  return id;
}

const sha256Buffer = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

function collectWorkspaceFiles(rootDir: string, currentDir: string, out: string[], matcher: GitignoreMatcher): void {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (!matcher.isIgnored(rel, true)) collectWorkspaceFiles(rootDir, fullPath, out, matcher);
    } else if (entry.isFile() && !matcher.isIgnored(rel, false)) {
      out.push(rel);
    }
  }
}

function pruneEmptyDirs(rootDir: string, currentDir: string, matcher: GitignoreMatcher): void {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
    const childDir = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, childDir).split(path.sep).join('/');
    if (matcher.isIgnored(rel, true)) continue;
    pruneEmptyDirs(rootDir, childDir, matcher);
    if (readdirSync(childDir).length === 0) rmSync(childDir, { recursive: true, force: true });
  }
}

function resolveRealWithMissingSuffix(targetPath: string, depth = 0): string {
  if (depth > 40) throw new Error(`Too many levels of symbolic links: "${targetPath}"`);
  let current = path.resolve(targetPath);
  const suffix: string[] = [];
  while (!existsSync(current)) {
    try {
      if (lstatSync(current).isSymbolicLink()) {
        const linkTarget = path.resolve(path.dirname(current), readlinkSync(current));
        return path.join(resolveRealWithMissingSuffix(linkTarget, depth + 1), ...suffix);
      }
    } catch { /* non-existent segment */ }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(targetPath);
    suffix.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync(current), ...suffix);
}

const MATRIX_CUSTOMIZATION_RE = /^\.matrix\/(?:rules|skills|macros|automations|plugins)(?:\/|$)/i;

function isPersistenceVectorRel(rel: string): boolean {
  const norm = rel.split(path.sep).join('/').toLowerCase();
  if (MATRIX_CUSTOMIZATION_RE.test(norm)) return false;
  return norm === '.git/hooks' || norm.startsWith('.git/hooks/') ||
    norm === '.git/config' || norm.startsWith('.git/config/') ||
    norm === '.matrix' || norm.startsWith('.matrix/') || norm === '.vscode/tasks.json';
}

/**
 * Validates that `targetPath` resolves strictly inside `workspaceDir` and does not
 * target persistence vectors (`.git/hooks`, `.git/config`, `.matrix/`, `.vscode/tasks.json`)
 * or protected credential paths. Returns the resolved absolute path.
 */
export function assertWritableWorkspacePath(workspaceDir: string, targetPath: string): string {
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, targetPath);
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${targetPath}" escapes workspace directory "${root}"`);
  }

  const realRoot = resolveRealWithMissingSuffix(root);
  const realTarget = resolveRealWithMissingSuffix(resolved);
  const realRel = path.relative(realRoot, realTarget);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Path "${targetPath}" resolves outside workspace directory "${root}"`);
  }
  if (isPersistenceVectorRel(rel) || isPersistenceVectorRel(realRel)) {
    throw new Error(`Write access to persistence vector "${rel}" is forbidden`);
  }
  const checks = [
    isProtectedPathOrCommand(targetPath),
    isProtectedWorkspacePath(resolved, root),
    isProtectedWorkspacePath(realTarget, realRoot),
  ];
  for (const protection of checks) {
    if (protection.blocked) {
      throw new Error(protection.reason ?? `Protected path "${targetPath}" is forbidden`);
    }
  }
  return resolved;
}

/**
 * Captures lightweight file-tree snapshots into `<workspaceDir>/.matrix/checkpoints/<turnId>`
 * and restores the workspace byte-for-byte on rollback.
 */
export class WorkspaceCheckpointer {
  /** Snapshots all non-ignored workspace files and returns a SHA-256 tree manifest summary. */
  createCheckpoint(workspaceDir: string, turnId: string): CheckpointSummary {
    const checkpointId = validateTurnOrCheckpointId(turnId);
    const root = path.resolve(workspaceDir);
    const checkpointDir = path.join(root, '.matrix', 'checkpoints', checkpointId);
    const manifestPath = path.join(checkpointDir, 'manifest.json');
    if (existsSync(manifestPath)) {
      const existing = JSON.parse(readFileSync(manifestPath, 'utf8')) as CheckpointManifest;
      return { checkpointId: existing.checkpointId, treeHash: existing.treeHash, fileCount: existing.files.length };
    }
    mkdirSync(checkpointDir, { recursive: true });

    const matcher = createGitignoreMatcher(root);
    const relPaths: string[] = [];
    collectWorkspaceFiles(root, root, relPaths, matcher);
    relPaths.sort();

    const files: ManifestFileEntry[] = [];
    for (const relPath of relPaths) {
      const srcPath = path.join(root, relPath);
      const data = readFileSync(srcPath);
      const sha256 = sha256Buffer(data);
      writeCasBlob(root, sha256, data);
      files.push({ path: relPath, sha256 });
    }
    const treeHash = sha256Buffer(Buffer.from(files.map((f) => `${f.path}:${f.sha256}`).join('\n'), 'utf8'));
    const manifest: CheckpointManifest = { version: 2, checkpointId, treeHash, createdAt: new Date().toISOString(), files };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    return { checkpointId, treeHash, fileCount: files.length };
  }

  /** Restores `workspaceDir` to the exact byte-for-byte state captured in `checkpointId`. */
  rollbackToCheckpoint(workspaceDir: string, checkpointId: string): RollbackSummary {
    const safeId = validateTurnOrCheckpointId(checkpointId);
    const root = path.resolve(workspaceDir);
    const checkpointDir = path.join(root, '.matrix', 'checkpoints', safeId);
    const manifestPath = path.join(checkpointDir, 'manifest.json');
    const filesDir = path.join(checkpointDir, 'files');
    if (!existsSync(manifestPath)) throw new Error(`Checkpoint "${safeId}" does not exist in "${root}"`);

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as CheckpointManifest;
    const validatedTargets = new Map<string, string>();
    for (const entry of manifest.files) {
      if (path.isAbsolute(entry.path)) throw new Error(`Manifest path "${entry.path}" must be relative`);
      validatedTargets.set(entry.path, assertWritableWorkspacePath(root, entry.path));
    }

    let restoredFiles = 0;
    for (const entry of manifest.files) {
      const targetPath = validatedTargets.get(entry.path)!;
      if (!existsSync(targetPath) || sha256Buffer(readFileSync(targetPath)) !== entry.sha256) {
        mkdirSync(path.dirname(targetPath), { recursive: true });
        const legacySnapshotPath = path.join(filesDir, entry.path);
        if (existsSync(legacySnapshotPath)) {
          copyFileSync(legacySnapshotPath, targetPath);
        } else {
          writeFileSync(targetPath, readCasBlob(root, entry.sha256));
        }
        restoredFiles++;
      }
    }

    const matcher = createGitignoreMatcher(root);
    const expectedPaths = new Set(manifest.files.map((entry) => entry.path));
    const currentPaths: string[] = [];
    collectWorkspaceFiles(root, root, currentPaths, matcher);

    let removedFiles = 0;
    for (const relPath of currentPaths) {
      if (!expectedPaths.has(relPath)) { unlinkSync(path.join(root, relPath)); removedFiles++; }
    }
    pruneEmptyDirs(root, root, matcher);
    return { restoredFiles, removedFiles };
  }
}
