/**
 * @fileoverview Content-Addressed Store (CAS) with gzip compression and mark-and-sweep
 * retention pruning for `.matrix/checkpoints` (ADR D11).
 */

import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

/** Subdirectory under `.matrix/checkpoints/` holding deduplicated `.gz` blobs. */
export const OBJECTS_DIR_NAME = 'objects';

const SAFE_CKPT_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/** Result returned after pruning expired checkpoints and sweeping unreferenced CAS blobs. */
export interface WorkspaceCheckpointPruneResult {
  workspaceDir: string;
  keptCheckpoints: number;
  removedCheckpoints: number;
  removedObjects: number;
  reclaimedBytes: number;
}

/** Validates a checkpoint/turn directory identifier, rejecting traversal and `objects`. */
export function isSafeCheckpointId(id: string): boolean {
  return Boolean(id && id !== '.' && id !== '..' && id !== OBJECTS_DIR_NAME && SAFE_CKPT_RE.test(id));
}

/** Validates a 64-character lowercase/uppercase SHA-256 hex digest. */
export function isValidSha256(hash: string): boolean {
  return typeof hash === 'string' && SHA256_HEX_RE.test(hash);
}

/** Resolves the CAS object path `<workspaceDir>/.matrix/checkpoints/objects/<sha[:2]>/<sha>.gz`. */
export function getCasBlobPath(workspaceDir: string, sha256: string): string {
  if (!isValidSha256(sha256)) throw new Error(`Invalid CAS SHA-256 hash: "${sha256}"`);
  const norm = sha256.toLowerCase();
  return path.join(path.resolve(workspaceDir), '.matrix', 'checkpoints', OBJECTS_DIR_NAME, norm.slice(0, 2), `${norm}.gz`);
}

/**
 * Atomically writes `data` compressed with gzip into the workspace CAS store if not already present.
 */
export function writeCasBlob(workspaceDir: string, sha256: string, data: Buffer): void {
  const blobPath = getCasBlobPath(workspaceDir, sha256);
  if (existsSync(blobPath)) return;
  mkdirSync(path.dirname(blobPath), { recursive: true });
  const tmpPath = `${blobPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmpPath, gzipSync(data));
    try {
      renameSync(tmpPath, blobPath);
    } catch (err) {
      if (!existsSync(blobPath)) throw err;
    }
  } finally {
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch { /* ignore temp cleanup failure */ }
    }
  }
}

/** Reads and gunzips a CAS blob by its SHA-256 hash. */
export function readCasBlob(workspaceDir: string, sha256: string): Buffer {
  const blobPath = getCasBlobPath(workspaceDir, sha256);
  if (!existsSync(blobPath)) throw new Error(`Missing CAS checkpoint blob "${sha256}" in "${workspaceDir}"`);
  return gunzipSync(readFileSync(blobPath));
}

function safeReadJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function getChildCheckpointIds(ckptDir: string): string[] {
  const children: string[] = [];
  const sub = safeReadJson<unknown>(path.join(ckptDir, 'sub-checkpoints.json'));
  if (Array.isArray(sub)) {
    for (const id of sub) {
      if (typeof id === 'string' && isSafeCheckpointId(id)) children.push(id);
    }
  }
  const shell = safeReadJson<{ checkpointId?: unknown }>(path.join(ckptDir, 'shell-ckpt.json'));
  if (shell && typeof shell.checkpointId === 'string' && isSafeCheckpointId(shell.checkpointId)) {
    children.push(shell.checkpointId);
  }
  return children;
}

/**
 * Collects all SHA-256 blob hashes referenced by surviving `manifest.json` and `files.json`
 * files across `<workspaceDir>/.matrix/checkpoints/`.
 */
export function collectReferencedBlobHashes(workspaceDir: string): Set<string> {
  const referenced = new Set<string>();
  const checkpointsRoot = path.join(path.resolve(workspaceDir), '.matrix', 'checkpoints');
  if (!existsSync(checkpointsRoot)) return referenced;

  for (const entry of readdirSync(checkpointsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSafeCheckpointId(entry.name)) continue;
    const ckptDir = path.join(checkpointsRoot, entry.name);

    const manifest = safeReadJson<{ files?: Array<{ sha256?: unknown }> }>(path.join(ckptDir, 'manifest.json'));
    if (manifest && Array.isArray(manifest.files)) {
      for (const f of manifest.files) {
        if (typeof f?.sha256 === 'string' && isValidSha256(f.sha256)) {
          referenced.add(f.sha256.toLowerCase());
        }
      }
    }

    const fileEntries = safeReadJson<Array<{ sha256?: unknown }>>(path.join(ckptDir, 'files.json'));
    if (Array.isArray(fileEntries)) {
      for (const f of fileEntries) {
        if (typeof f?.sha256 === 'string' && isValidSha256(f.sha256)) {
          referenced.add(f.sha256.toLowerCase());
        }
      }
    }
  }
  return referenced;
}

/**
 * Deletes unreferenced `.gz` blobs from `<workspaceDir>/.matrix/checkpoints/objects/`
 * and prunes empty prefix directories.
 */
export function sweepUnreferencedObjects(workspaceDir: string): { removedObjects: number; reclaimedBytes: number } {
  const root = path.resolve(workspaceDir);
  const objectsRoot = path.join(root, '.matrix', 'checkpoints', OBJECTS_DIR_NAME);
  if (!existsSync(objectsRoot)) return { removedObjects: 0, reclaimedBytes: 0 };

  const referenced = collectReferencedBlobHashes(root);
  let removedObjects = 0;
  let reclaimedBytes = 0;

  for (const bucket of readdirSync(objectsRoot, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const bucketDir = path.join(objectsRoot, bucket.name);
    for (const obj of readdirSync(bucketDir, { withFileTypes: true })) {
      if (!obj.isFile() || !obj.name.endsWith('.gz')) continue;
      const hash = obj.name.slice(0, -3).toLowerCase();
      if (!referenced.has(hash)) {
        const objPath = path.join(bucketDir, obj.name);
        try {
          reclaimedBytes += statSync(objPath).size;
          unlinkSync(objPath);
          removedObjects++;
        } catch { /* ignore concurrent unlink */ }
      }
    }
    try {
      if (readdirSync(bucketDir).length === 0) rmSync(bucketDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }

  return { removedObjects, reclaimedBytes };
}

/**
 * Removes a checkpoint directory and its cascading child checkpoints (`sub-checkpoints.json` /
 * `shell-ckpt.json`), optionally running mark-and-sweep GC on `objects/`.
 */
export function deleteCheckpointDir(
  workspaceDir: string,
  checkpointId: string,
  opts?: { sweep?: boolean; visited?: Set<string> },
): { removedCheckpoints: number; removedObjects: number; reclaimedBytes: number } {
  if (!isSafeCheckpointId(checkpointId)) {
    return { removedCheckpoints: 0, removedObjects: 0, reclaimedBytes: 0 };
  }
  const visited = opts?.visited ?? new Set<string>();
  if (visited.has(checkpointId)) {
    return { removedCheckpoints: 0, removedObjects: 0, reclaimedBytes: 0 };
  }
  visited.add(checkpointId);

  const root = path.resolve(workspaceDir);
  const ckptDir = path.join(root, '.matrix', 'checkpoints', checkpointId);
  let removedCheckpoints = 0;

  if (existsSync(ckptDir)) {
    const children = getChildCheckpointIds(ckptDir);
    for (const childId of children) {
      const childRes = deleteCheckpointDir(root, childId, { sweep: false, visited });
      removedCheckpoints += childRes.removedCheckpoints;
    }
    rmSync(ckptDir, { recursive: true, force: true });
    removedCheckpoints++;
  }

  if (opts?.sweep !== false) {
    const swept = sweepUnreferencedObjects(root);
    return { removedCheckpoints, ...swept };
  }
  return { removedCheckpoints, removedObjects: 0, reclaimedBytes: 0 };
}

function resolveCheckpointTimestampMs(ckptDir: string): number {
  const manifestPath = path.join(ckptDir, 'manifest.json');
  const manifest = safeReadJson<{ createdAt?: unknown }>(manifestPath);
  if (manifest && typeof manifest.createdAt === 'string') {
    const parsed = Date.parse(manifest.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  let newest = 0;
  for (const candidate of [manifestPath, path.join(ckptDir, 'files.json'), ckptDir]) {
    if (!existsSync(candidate)) continue;
    try {
      const mtime = statSync(candidate).mtimeMs;
      if (mtime > newest) newest = mtime;
    } catch { /* ignore */ }
  }
  return newest;
}

/**
 * Retains the newest `retentionCount` top-level checkpoints (and their transitive children)
 * in `<workspaceDir>/.matrix/checkpoints/`, deletes older checkpoints, and sweeps orphaned CAS blobs.
 */
export function pruneWorkspaceCheckpoints(workspaceDir: string, retentionCount: number): WorkspaceCheckpointPruneResult {
  const root = path.resolve(workspaceDir);
  const keep = Math.max(0, Math.floor(Number.isFinite(retentionCount) ? retentionCount : 0));
  const checkpointsRoot = path.join(root, '.matrix', 'checkpoints');
  if (!existsSync(checkpointsRoot)) {
    return { workspaceDir: root, keptCheckpoints: 0, removedCheckpoints: 0, removedObjects: 0, reclaimedBytes: 0 };
  }

  const allDirs = new Set<string>();
  const childIds = new Set<string>();
  const childrenMap = new Map<string, string[]>();

  for (const entry of readdirSync(checkpointsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSafeCheckpointId(entry.name)) continue;
    allDirs.add(entry.name);
    const children = getChildCheckpointIds(path.join(checkpointsRoot, entry.name));
    childrenMap.set(entry.name, children);
    for (const c of children) childIds.add(c);
  }

  const topLevel: Array<{ id: string; ts: number }> = [];
  for (const id of allDirs) {
    if (childIds.has(id)) continue;
    topLevel.push({ id, ts: resolveCheckpointTimestampMs(path.join(checkpointsRoot, id)) });
  }
  topLevel.sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id));

  const protectedIds = new Set<string>();
  const markProtected = (id: string) => {
    if (protectedIds.has(id) || !allDirs.has(id)) return;
    protectedIds.add(id);
    for (const child of childrenMap.get(id) ?? []) markProtected(child);
  };

  const keptTopLevel = topLevel.slice(0, keep);
  for (const item of keptTopLevel) markProtected(item.id);

  let removedCheckpoints = 0;
  for (const id of allDirs) {
    if (protectedIds.has(id)) continue;
    rmSync(path.join(checkpointsRoot, id), { recursive: true, force: true });
    removedCheckpoints++;
  }

  const swept = sweepUnreferencedObjects(root);
  return {
    workspaceDir: root,
    keptCheckpoints: keptTopLevel.length,
    removedCheckpoints,
    removedObjects: swept.removedObjects,
    reclaimedBytes: swept.reclaimedBytes,
  };
}
