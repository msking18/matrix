/**
 * @fileoverview Fail-closed pre-edit file snapshots, checkpoint rollbacks, shell checkpointing,
 * scoped write/edit/multi_edit/move/delete execution, provenance event seams, and attachment inspection.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { ProvenanceRepository } from '../../../../../../packages/storage/src/index.ts';
import { readCasBlob, WorkspaceCheckpointer, writeCasBlob } from '../../../../../../packages/sandbox/src/index.ts';
import type { HarnessAttachmentInput } from '../../../ipc/harness-contracts.ts';
import { buildCompactDiff } from './agent-tools-defs.ts';
import { resolveScopedWritePath } from '../../workspace/workspace-scope.helper.ts';
import { WorkspaceSettingsStore, type WorkspaceFolderConfig } from '../../workspace/workspace-settings-store.ts';

/** Pre-edit file state entry persisted to `<workspaceDir>/.matrix/checkpoints/<id>/files.json`. */
export interface FileSnapshotEntry { filePath: string; existed: boolean; sha256?: string; contentBase64?: string; }

/** Structured file mutation event emitted by scoped write/edit/move/delete tools for provenance tracking. */
export interface ToolProvEvent {
  kind: 'edit' | 'move' | 'delete'; relPath: string;
  prevText?: string; nextText?: string; sourcePath?: string; destPath?: string; existed?: boolean;
}

export interface EditProvenanceMeta {
  provRepo?: ProvenanceRepository; projectId?: string; nodeId?: string;
  turnId?: string; provider?: ProviderId; modelId?: string; apiKeyId?: string | null; memoryNodeIds?: string[];
}

export interface ScopedToolParams extends EditProvenanceMeta {
  mode: 'project' | 'quick_chat'; wsDir: string; checkpointId?: string;
  args: Record<string, unknown>; folders?: WorkspaceFolderConfig;
}

export const SAFE_CKPT_RE = /^[A-Za-z0-9._-]+$/;

/** Normalizes absolute paths inside quick chat tool arguments relative to the temp workspace root. */
export const normQuickChatRel = (wsDir: string, raw: string, isDir = false): string => {
  if (!raw || !isAbsolute(raw)) return raw || (isDir ? '.' : '');
  const rel = relative(wsDir, resolve(raw));
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : (isDir ? '.' : basename(resolve(raw)));
};

/** Applies a `$`-safe, CRLF/LF-preserving text replacement with uniqueness enforcement unless `replaceAll` is true. */
export function applyTextEdit(prevText: string, oldText: string, newText: string, replaceAll: boolean, relPath: string): string {
  if (oldText.length === 0) throw new Error(`oldText must be non-empty in ${relPath}.`);
  const eol = prevText.includes('\r\n') ? '\r\n' : '\n';
  const normPrev = prevText.replace(/\r\n/g, '\n'), normOld = oldText.replace(/\r\n/g, '\n'), normNew = newText.replace(/\r\n/g, '\n');
  const parts = normPrev.split(normOld), count = parts.length - 1;
  if (count === 0) throw new Error(`oldText not found in ${relPath}. Re-read the target lines with read_file to verify exact current content before retrying.`);
  if (count > 1 && !replaceAll) throw new Error(`oldText matched ${count} locations in ${relPath}; include more context or pass replaceAll: true.`);
  const nextNorm = replaceAll ? parts.join(normNew) : normPrev.replace(normOld, () => normNew);
  return eol === '\r\n' ? nextNorm.replace(/\n/g, '\r\n') : nextNorm;
}

/** Persists original file bytes before first mutation in a checkpoint, failing closed on invalid ids. */
export function snapshotPreEditFailClosed(workspaceDir: string, ckptId: string, relPath: string, targetAbs: string): void {
  if (!ckptId || ckptId === '.' || ckptId === '..' || ckptId === 'objects' || !SAFE_CKPT_RE.test(ckptId)) throw new Error('Invalid or missing checkpointId for file snapshot.');
  const ckptDir = join(resolve(workspaceDir), '.matrix', 'checkpoints', ckptId);
  if (!relPath.startsWith('@ext/') && existsSync(join(ckptDir, 'manifest.json'))) return;
  const snapPath = join(ckptDir, 'files.json');
  const entries: FileSnapshotEntry[] = existsSync(snapPath) ? JSON.parse(readFileSync(snapPath, 'utf8')) : [];
  if (!Array.isArray(entries)) throw new Error('Corrupt checkpoint snapshot index.');
  if (entries.some((e) => e.filePath === relPath)) return;
  const existed = existsSync(targetAbs);
  if (existed) {
    const buf = readFileSync(targetAbs);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    writeCasBlob(workspaceDir, sha256, buf);
    entries.push({ filePath: relPath, existed: true, sha256 });
  } else {
    entries.push({ filePath: relPath, existed: false });
  }
  mkdirSync(dirname(snapPath), { recursive: true });
  writeFileSync(snapPath, JSON.stringify(entries, null, 2), 'utf8');
}

/** Restores or deletes per-file snapshots saved in `<workspaceDir>/.matrix/checkpoints/<id>/files.json`. */
export function rollbackFileSnapshots(workspaceDir: string, checkpointId: string, folders?: WorkspaceFolderConfig): { restored: number; removed: number } {
  if (!checkpointId || checkpointId === '.' || checkpointId === '..' || checkpointId === 'objects' || !SAFE_CKPT_RE.test(checkpointId)) return { restored: 0, removed: 0 };
  const snapPath = join(resolve(workspaceDir), '.matrix', 'checkpoints', checkpointId, 'files.json');
  if (!existsSync(snapPath)) return { restored: 0, removed: 0 };
  const resolvedFolders = folders ?? new WorkspaceSettingsStore(workspaceDir).getSettings().folders;
  const rollbackScope: WorkspaceFolderConfig = { includedSubdirs: [], excludedSubdirs: [], externalFolders: resolvedFolders.externalFolders };
  let restored = 0, removed = 0;
  for (const entry of JSON.parse(readFileSync(snapPath, 'utf8')) as FileSnapshotEntry[]) {
    const { abs } = resolveScopedWritePath(workspaceDir, entry.filePath, rollbackScope);
    if (entry.existed) {
      mkdirSync(dirname(abs), { recursive: true });
      const data = entry.sha256 ? readCasBlob(workspaceDir, entry.sha256) : Buffer.from(entry.contentBase64 ?? '', 'base64');
      writeFileSync(abs, data);
      restored++;
    }
    else if (existsSync(abs)) { unlinkSync(abs); removed++; }
  }
  return { restored, removed };
}

/** Creates a one-time workspace checkpoint before the first shell execution in a project turn. */
export function ensureShellCheckpoint(wsDir: string, checkpointId: string | undefined, checkpointedShell?: Set<string>): void {
  if (!checkpointId || !SAFE_CKPT_RE.test(checkpointId) || checkpointedShell?.has(checkpointId)) return;
  if (existsSync(join(wsDir, '.matrix', 'checkpoints', checkpointId, 'manifest.json'))) return;
  new WorkspaceCheckpointer().createCheckpoint(wsDir, checkpointId);
  checkpointedShell?.add(checkpointId);
}

/** Executes scoped `write_file` / `edit_file` with fail-closed snapshotting, compact diffing, and provenance event seam. */
export function runScopedWriteOrEdit(p: ScopedToolParams & { toolName: 'write_file' | 'edit_file' }): { output: string; diffText: string; editedFile: string; provEvent: ToolProvEvent } {
  const rawArg = String(p.args.filePath ?? p.args.path ?? '').trim();
  const rawPath = p.mode === 'quick_chat' ? normQuickChatRel(p.wsDir, rawArg, false) : rawArg;
  if (!rawPath) throw new Error(`${p.toolName} requires filePath.`);
  const { abs: targetAbs, rel: relPath } = resolveScopedWritePath(p.wsDir, rawPath, p.folders);
  const existed = existsSync(targetAbs), prevText = existed ? readFileSync(targetAbs, 'utf8') : '';
  let nextText: string;
  if (p.toolName === 'write_file') {
    if (typeof p.args.content !== 'string') throw new Error('write_file requires content.');
    nextText = p.args.content;
  } else if (typeof p.args.oldText === 'string' && typeof p.args.newText === 'string') {
    if (!existed) throw new Error(`oldText not found in ${relPath}.`);
    nextText = applyTextEdit(prevText, p.args.oldText, p.args.newText, Boolean(p.args.replaceAll), relPath);
  } else if (typeof p.args.oldText === 'string') {
    throw new Error('edit_file requires newText when oldText is provided.');
  } else if (typeof p.args.content === 'string') {
    nextText = p.args.content;
  } else {
    throw new Error('edit_file requires content or oldText/newText.');
  }
  if (p.mode === 'project') snapshotPreEditFailClosed(p.wsDir, p.checkpointId ?? '', relPath, targetAbs);
  mkdirSync(dirname(targetAbs), { recursive: true });
  writeFileSync(targetAbs, nextText, 'utf8');
  const diff = buildCompactDiff(relPath, prevText, nextText);
  return { output: `${p.toolName === 'write_file' && !existed ? 'Created' : 'Updated'} ${relPath} (${nextText.length} bytes).`, diffText: diff.diffText, editedFile: relPath, provEvent: { kind: 'edit', relPath, prevText, nextText, existed } };
}

/** Atomically validates and applies multiple sequential edits to one file before touching disk. */
export function runMultiEdit(p: ScopedToolParams): { output: string; diffText: string; editedFile: string; provEvent: ToolProvEvent } {
  const rawPath = p.mode === 'quick_chat' ? normQuickChatRel(p.wsDir, String(p.args.filePath ?? '').trim(), false) : String(p.args.filePath ?? '').trim();
  if (!rawPath) throw new Error('multi_edit requires filePath.');
  let edits = p.args.edits;
  if (typeof edits === 'string') {
    try { edits = JSON.parse(edits.trim()); }
    catch { throw new Error('multi_edit received malformed stringified JSON for edits; pass a native JSON array of { oldText, newText } objects (or use edit_file for a single edit).'); }
  }
  if (!Array.isArray(edits) || edits.length === 0) throw new Error('multi_edit requires a non-empty edits array.');
  const { abs: targetAbs, rel: relPath } = resolveScopedWritePath(p.wsDir, rawPath, p.folders);
  if (!existsSync(targetAbs)) throw new Error(`File not found: ${relPath}`);
  const prevText = readFileSync(targetAbs, 'utf8');
  let nextText = prevText;
  for (let i = 0; i < edits.length; i++) {
    const ed = edits[i] as Record<string, unknown> | null;
    if (!ed || typeof ed.oldText !== 'string' || typeof ed.newText !== 'string') throw new Error(`multi_edit edit #${i + 1} requires oldText and newText.`);
    try { nextText = applyTextEdit(nextText, ed.oldText, ed.newText, Boolean(ed.replaceAll), relPath); }
    catch (err) { throw new Error(`multi_edit edit #${i + 1} failed: ${(err as Error).message}`); }
  }
  if (p.mode === 'project') snapshotPreEditFailClosed(p.wsDir, p.checkpointId ?? '', relPath, targetAbs);
  writeFileSync(targetAbs, nextText, 'utf8');
  const diff = buildCompactDiff(relPath, prevText, nextText);
  return { output: `Applied ${edits.length} edits to ${relPath} (${nextText.length} bytes).`, diffText: diff.diffText, editedFile: relPath, provEvent: { kind: 'edit', relPath, prevText, nextText, existed: true } };
}

/** Moves or renames a file with fail-closed pre-edit snapshots on both source and destination. */
export function runMoveFile(p: ScopedToolParams): { output: string; editedFile: string; provEvent: ToolProvEvent } {
  const srcRaw = p.mode === 'quick_chat' ? normQuickChatRel(p.wsDir, String(p.args.sourcePath ?? '').trim(), false) : String(p.args.sourcePath ?? '').trim();
  const dstRaw = p.mode === 'quick_chat' ? normQuickChatRel(p.wsDir, String(p.args.destinationPath ?? '').trim(), false) : String(p.args.destinationPath ?? '').trim();
  if (!srcRaw || !dstRaw) throw new Error('move_file requires sourcePath and destinationPath.');
  const { abs: srcAbs, rel: srcRel } = resolveScopedWritePath(p.wsDir, srcRaw, p.folders);
  const { abs: dstAbs, rel: dstRel } = resolveScopedWritePath(p.wsDir, dstRaw, p.folders);
  if (!existsSync(srcAbs) || !statSync(srcAbs).isFile()) throw new Error(`Source file not found: ${srcRel}`);
  if (existsSync(dstAbs) && !p.args.overwrite) throw new Error(`Destination "${dstRel}" already exists; pass overwrite: true to replace.`);
  const movedText = readFileSync(srcAbs, 'utf8');
  if (p.mode === 'project') { snapshotPreEditFailClosed(p.wsDir, p.checkpointId ?? '', srcRel, srcAbs); snapshotPreEditFailClosed(p.wsDir, p.checkpointId ?? '', dstRel, dstAbs); }
  mkdirSync(dirname(dstAbs), { recursive: true });
  try { renameSync(srcAbs, dstAbs); }
  catch (err) { if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err; copyFileSync(srcAbs, dstAbs); unlinkSync(srcAbs); }
  return { output: JSON.stringify({ ok: true, movedFrom: srcRel, movedTo: dstRel }), editedFile: dstRel, provEvent: { kind: 'move', relPath: dstRel, sourcePath: srcRel, destPath: dstRel, nextText: movedText } };
}

/** Deletes a workspace file after capturing a fail-closed pre-edit snapshot. */
export function runDeleteFile(p: ScopedToolParams): { output: string; editedFile: string; provEvent: ToolProvEvent } {
  const rawPath = p.mode === 'quick_chat' ? normQuickChatRel(p.wsDir, String(p.args.filePath ?? '').trim(), false) : String(p.args.filePath ?? '').trim();
  if (!rawPath) throw new Error('delete_file requires filePath.');
  const { abs: targetAbs, rel: relPath } = resolveScopedWritePath(p.wsDir, rawPath, p.folders);
  if (!existsSync(targetAbs) || !statSync(targetAbs).isFile()) throw new Error(`File not found: ${relPath}`);
  if (p.mode === 'project') snapshotPreEditFailClosed(p.wsDir, p.checkpointId ?? '', relPath, targetAbs);
  unlinkSync(targetAbs);
  return { output: JSON.stringify({ ok: true, deleted: relPath }), editedFile: relPath, provEvent: { kind: 'delete', relPath } };
}

/** Formats text or metadata preview for a turn-attached file matching `name`. */
export function runInspectAttachment(attachments: HarnessAttachmentInput[], name: string): string {
  const q = name.trim().toLowerCase(), att = attachments.find((a) => a.name.toLowerCase() === q) ?? attachments.find((a) => a.name.toLowerCase().includes(q));
  if (!att) throw new Error(`Attachment "${name}" not found.`);
  if (att.textContent !== undefined) return `[Attachment ${att.name} (${att.kind}, ${att.sizeBytes}B)]\n${att.textContent.slice(0, 32768)}`;
  if (att.contentBase64 !== undefined && (att.kind === 'text' || /text\/|json|xml|javascript|typescript|markdown/i.test(att.mimeType ?? ''))) {
    return `[Attachment ${att.name} (${att.kind}, ${att.sizeBytes}B)]\n${Buffer.from(att.contentBase64, 'base64').toString('utf8').slice(0, 32768)}`;
  }
  return JSON.stringify({ name: att.name, kind: att.kind, path: att.path, mimeType: att.mimeType, sizeBytes: att.sizeBytes, ...(att.contentBase64 ? { encoding: 'base64', preview: att.contentBase64.slice(0, 96) } : {}) });
}
