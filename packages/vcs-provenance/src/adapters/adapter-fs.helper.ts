/**
 * @fileoverview Shared filesystem snapshot, task sanitization, and JSONL
 * provenance persistence helpers for VCS adapters (ADR D3 & ADR D12).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProvenanceCommitManifest, VCSKind } from '../../../shared-types/src/index.ts';
import type { IsolatedWorkspaceHandle, MergeResult } from '../vcs-types.ts';

const IGNORED_SNAPSHOT_ENTRIES = new Set([
  '.matrix',
  '.git',
  '.hg',
  '.jj',
  '.svn',
  'node_modules',
]);

/** Normalizes a branch or task identifier into a filesystem-safe segment. */
export function sanitizeTaskName(branchOrTaskName: string): string {
  const cleaned = branchOrTaskName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return cleaned.length > 0 ? cleaned : 'task';
}

/** Returns true if the given filesystem path exists and is accessible. */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Appends a revision-keyed provenance manifest record to a JSONL sidecar file. */
export async function appendProvenanceJsonl(
  jsonlPath: string,
  revisionId: string,
  manifest: ProvenanceCommitManifest,
): Promise<void> {
  await fs.mkdir(path.dirname(jsonlPath), { recursive: true });
  const record: ProvenanceCommitManifest = { ...manifest, revisionId };
  await fs.appendFile(jsonlPath, `${JSON.stringify(record)}\n`, 'utf8');
}

/** Reads the latest provenance manifest matching `revisionId` from a JSONL file. */
export async function readProvenanceJsonl(
  jsonlPath: string,
  revisionId: string,
): Promise<ProvenanceCommitManifest | null> {
  if (!(await pathExists(jsonlPath))) {
    return null;
  }
  const raw = await fs.readFile(jsonlPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as ProvenanceCommitManifest;
      if (parsed.revisionId === revisionId) {
        return parsed;
      }
    } catch {
      // Ignore malformed trailing lines in append-only logs.
    }
  }
  return null;
}

/**
 * Recursively copies workspace files into an isolated snapshot directory,
 * skipping `.matrix`, VCS metadata folders, and `node_modules`.
 */
export async function copyWorkspaceSnapshot(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_SNAPSHOT_ENTRIES.has(entry.name)) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyWorkspaceSnapshot(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

/**
 * Copies changed or newly created files from an isolated snapshot directory
 * back into the root workspace, returning the relative paths synced.
 */
export async function applyWorkspaceSnapshot(
  snapshotDir: string,
  rootDir: string,
  prefix = '',
): Promise<string[]> {
  if (!(await pathExists(snapshotDir))) {
    return [];
  }
  const synced: string[] = [];
  const entries = await fs.readdir(snapshotDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_SNAPSHOT_ENTRIES.has(entry.name)) {
      continue;
    }
    const srcPath = path.join(snapshotDir, entry.name);
    const destPath = path.join(rootDir, entry.name);
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      synced.push(...(await applyWorkspaceSnapshot(srcPath, destPath, relPath)));
    } else if (entry.isFile() && (await fileDiffers(srcPath, destPath))) {
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await fs.copyFile(srcPath, destPath);
      synced.push(relPath);
    }
  }
  return synced;
}

/** Provisions a `.matrix/snapshots/<task>` workspace copy and returns its handle. */
export async function createSnapshotHandle(
  kind: VCSKind,
  workspacePath: string,
  branchOrTaskName: string,
): Promise<IsolatedWorkspaceHandle> {
  const safeTask = sanitizeTaskName(branchOrTaskName);
  const isolatedPath = path.join(workspacePath, '.matrix', 'snapshots', safeTask);
  await copyWorkspaceSnapshot(workspacePath, isolatedPath);
  return { kind, rootWorkspacePath: workspacePath, isolatedPath, branchOrTaskId: safeTask };
}

/** Syncs modified snapshot files back into `rootWorkspacePath` as a clean MergeResult. */
export async function applySnapshotHandle(
  handle: IsolatedWorkspaceHandle,
): Promise<MergeResult> {
  const synced = await applyWorkspaceSnapshot(handle.isolatedPath, handle.rootWorkspacePath);
  return {
    merged: true,
    conflictFiles: [],
    summary: `Synced ${synced.length} changed file(s) from snapshot ${handle.branchOrTaskId}`,
  };
}

async function fileDiffers(srcPath: string, destPath: string): Promise<boolean> {
  if (!(await pathExists(destPath))) {
    return true;
  }
  const [srcBuf, destBuf] = await Promise.all([fs.readFile(srcPath), fs.readFile(destPath)]);
  return !srcBuf.equals(destBuf);
}
