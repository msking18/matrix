/**
 * @fileoverview Per-run file freshness tracker: hard-blocks edits on files modified on disk
 * since last read/write, and flags unread existing files with a soft warning.
 */
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveScopedReadPath } from '../../workspace/workspace-scope.helper.ts';
import type { WorkspaceFolderConfig } from '../../workspace/workspace-settings-store.ts';

interface FileStatSnapshot {
  mtimeMs: number;
  size: number;
}

function normKey(absPath: string): string {
  const abs = resolve(absPath);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function readStat(absPath: string): FileStatSnapshot | null {
  try {
    const st = statSync(absPath);
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

/** Tracks per-run file `mtimeMs` and `size` snapshots to catch stale reads and unread edits. */
export class FileFreshnessGuard {
  private readonly tracked = new Map<string, FileStatSnapshot>();

  /** Seeds initial snapshots for `@file`-hydrated paths at turn start. */
  seedMentionedFiles(
    workspaceDir: string | undefined,
    filePaths: readonly string[] | undefined,
    folders?: WorkspaceFolderConfig,
  ): void {
    if (!workspaceDir || !filePaths?.length) return;
    for (const rel of filePaths.slice(0, 6)) {
      try {
        const { abs } = resolveScopedReadPath(workspaceDir, rel, folders);
        this.recordRead(abs);
      } catch {
        /* ignore unscoped or unreadable @file mentions */
      }
    }
  }

  /** Records a fresh disk snapshot after `read_file` succeeds. */
  recordRead(absPath: string): void {
    const snap = readStat(absPath);
    if (snap) this.tracked.set(normKey(absPath), snap);
  }

  /** Updates the tracked snapshot after Matrix's own write/edit succeeds. */
  recordWrite(absPath: string): void {
    const snap = readStat(absPath);
    if (snap) this.tracked.set(normKey(absPath), snap);
  }

  /** Removes tracking for a deleted or moved-away file path. */
  clearPath(absPath: string): void {
    this.tracked.delete(normKey(absPath));
  }

  /**
   * Hard-blocks `write_file`/`edit_file`/`multi_edit` when a previously read file changed on disk,
   * and returns `{ unreadWarning: true }` for `edit_file`/`multi_edit` on an unread existing file.
   */
  checkBeforeWriteOrEdit(params: {
    toolName: 'write_file' | 'edit_file' | 'multi_edit';
    absPath: string;
    relPath: string;
  }): { unreadWarning: boolean } {
    if (!existsSync(params.absPath)) return { unreadWarning: false };
    const prev = this.tracked.get(normKey(params.absPath));
    if (prev) {
      const cur = readStat(params.absPath);
      if (cur && (cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size)) {
        throw new Error(
          `Stale file state for "${params.relPath}": modified on disk since last read. Call read_file on "${params.relPath}" before editing to avoid overwriting changes.`,
        );
      }
      return { unreadWarning: false };
    }
    return { unreadWarning: params.toolName === 'edit_file' || params.toolName === 'multi_edit' };
  }
}
