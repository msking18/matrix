/**
 * @fileoverview Fast stat-only workspace indexing, post-shell provenance reconciliation
 * (with rename + import-rewrite detection), and on-demand workspace disk reconciliation.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import type { AuthorType, ProvenanceSpanRecord, ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { ProvenanceRepository } from '../../../../../../packages/storage/src/index.ts';
import { createGitignoreMatcher } from '../../../../../../packages/sandbox/src/index.ts';
import { computeLineContentHash, normalizeProvenancePath, provenancePathKey, type EditAuthorAttribution } from '../../../../../../packages/vcs-provenance/src/index.ts';
import type { WorkspaceFolderConfig } from '../../workspace/workspace-settings-store.ts';
import { hasSpansDrifted, reconcileWithAst, withFileProvenanceLock } from './provenance-live.helper.ts';

/** Lightweight file metadata entry captured before/after shell commands. */
export interface FileStatEntry { size: number; mtimeMs: number; }

/** Options for {@link reconcilePostShellChanges}. */
export interface ReconcilePostShellOptions {
  provRepo: ProvenanceRepository; workspaceDir: string; projectId: string;
  nodeId: string; turnId: string; beforeIndex: Map<string, FileStatEntry>; foldersConfig?: WorkspaceFolderConfig;
  author: { authorType?: AuthorType; provider?: ProviderId | null; requestedModelId?: string | null; modelId?: string | null; upstreamProvider?: string | null; apiKeyId?: string | null; memoryNodeIds?: string[] };
  maxChangedFiles?: number;
}

const MAX_INDEX_FILES = 5_000, MAX_INDEX_BYTES = 512 * 1024, MAX_RECONCILE_BYTES = 256 * 1024, RENAME_MIN_SIMILARITY = 0.6, EMPTY_LINE_HASH = computeLineContentHash('');
const BINARY_EXTS = new Set('.png,.jpg,.jpeg,.gif,.webp,.ico,.bmp,.pdf,.zip,.tar,.gz,.7z,.rar,.db,.sqlite,.sqlite3,.wal,.shm,.exe,.dll,.so,.dylib,.bin,.wasm,.woff,.woff2,.ttf,.otf,.eot,.mp3,.mp4,.wav,.mov,.avi,.pyc,.class,.jar,.o,.obj,.a,.lib,.node'.split(','));
const normSeg = (s: string): string => s.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
const segMatch = (rel: string, folder: string): boolean => { const r = normSeg(rel), f = normSeg(folder); return Boolean(f) && (r === f || r.startsWith(`${f}/`)); };

/** Fast stat-only workspace file index respecting `.gitignore`, folder rules, binary skips, and size/count caps. */
export function captureWorkspaceFileIndex(workspaceDir: string, foldersConfig?: WorkspaceFolderConfig): Map<string, FileStatEntry> {
  const wsRoot = resolve(workspaceDir), out = new Map<string, FileStatEntry>();
  if (!existsSync(wsRoot)) return out;
  const matcher = createGitignoreMatcher(wsRoot);
  const excluded = foldersConfig?.excludedSubdirs ?? [], included = foldersConfig?.includedSubdirs ?? [];
  const walk = (dirAbs: string, relPrefix: string): void => {
    if (out.size >= MAX_INDEX_FILES) return;
    let entries;
    try { entries = readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.size >= MAX_INDEX_FILES || (!e.isDirectory() && !e.isFile())) continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name, isDir = e.isDirectory();
      if (matcher.isIgnored(rel, isDir) || excluded.some((ex) => segMatch(rel, ex))) continue;
      if (included.length > 0 && !included.some((inc) => segMatch(rel, inc) || (isDir && segMatch(inc, rel)))) continue;
      const full = join(dirAbs, e.name);
      if (isDir) { walk(full, rel); continue; }
      if (BINARY_EXTS.has(extname(e.name).toLowerCase())) continue;
      try {
        const st = statSync(full);
        if (st.size <= MAX_INDEX_BYTES) out.set(normalizeProvenancePath(wsRoot, rel), { size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* skip unreadable */ }
    }
  };
  walk(wsRoot, '');
  return out;
}

function readTextBounded(absPath: string, maxBytes = MAX_RECONCILE_BYTES): string | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = readFileSync(absPath);
    return buf.subarray(0, Math.min(buf.length, 8192)).includes(0) ? null : buf.toString('utf8');
  } catch { return null; }
}

interface HashSig { ordered: string[]; set: Set<string>; text?: string; }
const buildSig = (ordered: string[], text?: string): HashSig => {
  const nonEmpty = ordered.filter((h) => h !== EMPTY_LINE_HASH);
  return { ordered, set: new Set(nonEmpty.length > 0 ? nonEmpty : ordered), text };
};
function sigFromSpans(spans: ProvenanceSpanRecord[]): HashSig {
  const byLine = new Map<number, string>();
  for (const s of [...spans].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)) {
    for (let i = 0; i < s.lineContentHashes.length; i++) byLine.set(s.startLine + i, s.lineContentHashes[i]!);
  }
  return buildSig([...byLine.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]));
}

function matchRenamedPaths(
  wsRoot: string,
  missing: Array<{ rel: string; spans: ProvenanceSpanRecord[] }>,
  candidates: string[],
): { matched: Array<{ oldRel: string; newRel: string; exact: boolean; text: string }>; unmatchedOld: string[] } {
  const cache = new Map<string, HashSig | null>();
  const loadCand = (rel: string): HashSig | null => {
    if (cache.has(rel)) return cache.get(rel)!;
    const text = readTextBounded(join(wsRoot, rel));
    const sig = text === null ? null : buildSig(text === '' ? [] : text.split(/\r?\n/).map(computeLineContentHash), text);
    cache.set(rel, sig); return sig;
  };
  const scored: Array<{ oldRel: string; newRel: string; exact: boolean; score: number; jaccard: number; text: string }> = [];
  for (const m of missing) {
    const oldSig = sigFromSpans(m.spans);
    if (oldSig.set.size === 0) continue;
    for (const candRel of candidates) {
      const cSig = loadCand(candRel);
      if (!cSig || cSig.set.size === 0) continue;
      const exact = oldSig.ordered.length > 0 && oldSig.ordered.length === cSig.ordered.length && oldSig.ordered.every((h, i) => h === cSig.ordered[i]);
      let inter = 0;
      const [small, big] = oldSig.set.size <= cSig.set.size ? [oldSig.set, cSig.set] : [cSig.set, oldSig.set];
      for (const h of small) if (big.has(h)) inter++;
      const sim = inter / Math.min(oldSig.set.size, cSig.set.size);
      if (!exact && sim < RENAME_MIN_SIMILARITY) continue;
      const union = oldSig.set.size + cSig.set.size - inter;
      scored.push({ oldRel: m.rel, newRel: candRel, exact, score: exact ? 2 : sim, jaccard: union > 0 ? inter / union : 0, text: cSig.text! });
    }
  }
  scored.sort((a, b) => b.score - a.score || b.jaccard - a.jaccard);
  const usedOld = new Set<string>(), usedNew = new Set<string>(), matched: Array<{ oldRel: string; newRel: string; exact: boolean; text: string }> = [];
  for (const s of scored) { if (!usedOld.has(s.oldRel) && !usedNew.has(s.newRel)) { usedOld.add(s.oldRel); usedNew.add(s.newRel); matched.push({ oldRel: s.oldRel, newRel: s.newRel, exact: s.exact, text: s.text }); } }
  return { matched, unmatchedOld: missing.map((m) => m.rel).filter((r) => !usedOld.has(r)) };
}

/** Reconciles workspace file additions, modifications, renames, and deletes caused by a shell command. */
export async function reconcilePostShellChanges(opts: ReconcilePostShellOptions): Promise<void> {
  const { provRepo, workspaceDir, projectId, nodeId, turnId, beforeIndex, foldersConfig, author } = opts;
  const maxChanged = opts.maxChangedFiles ?? 60, wsRoot = resolve(workspaceDir);
  const afterIndex = captureWorkspaceFileIndex(wsRoot, foldersConfig);
  const deleted: string[] = [], added: string[] = [], modified: string[] = [];
  for (const [rel, prev] of beforeIndex) {
    const next = afterIndex.get(rel);
    if (!next) deleted.push(rel); else if (prev.size !== next.size || prev.mtimeMs !== next.mtimeMs) modified.push(rel);
  }
  for (const rel of afterIndex.keys()) if (!beforeIndex.has(rel)) added.push(rel);
  if (deleted.length === 0 && added.length === 0 && modified.length === 0) return;
  const llmAuthor = (filePath: string): EditAuthorAttribution => ({ authorType: author.authorType ?? 'LLM', projectId, conversationNodeId: nodeId, turnId, filePath, provider: author.provider ?? null, requestedModelId: author.requestedModelId ?? null, modelId: author.modelId ?? null, upstreamProvider: author.upstreamProvider ?? null, apiKeyId: author.apiKeyId ?? null, memoryNodeIds: author.memoryNodeIds ?? [], costUsd: 0 });
  const trackedDeleted = deleted.map((rel) => ({ rel, spans: provRepo.getFileSpans(projectId, rel) })).filter((d) => d.spans.length > 0);
  const { matched, unmatchedOld } = matchRenamedPaths(wsRoot, trackedDeleted, added), matchedAdded = new Set<string>();
  for (const m of matched) {
    matchedAdded.add(m.newRel);
    await withFileProvenanceLock(wsRoot, m.newRel, () => {
      provRepo.renameFileSpans(projectId, m.oldRel, m.newRel);
      if (!m.exact) provRepo.replaceFileSpans(projectId, m.newRel, reconcileWithAst(provRepo.getFileSpans(projectId, m.newRel, true), m.text, m.newRel, llmAuthor(m.newRel)));
    });
  }
  for (const oldRel of unmatchedOld) provRepo.markFileSpansDeleted(projectId, oldRel);
  const unmatchedAdded = added.filter((rel) => !matchedAdded.has(rel));
  if (modified.length + unmatchedAdded.length > maxChanged) return;
  for (const rel of [...modified, ...unmatchedAdded]) {
    const text = readTextBounded(join(wsRoot, rel));
    if (text !== null) await withFileProvenanceLock(wsRoot, rel, () => { provRepo.replaceFileSpans(projectId, rel, reconcileWithAst(provRepo.getFileSpans(projectId, rel, true), text, rel, llmAuthor(rel))); });
  }
}

/** Explicit on-demand disk reconciliation transferring moved spans, marking deleted files, and absorbing human edits. */
export function reconcileWorkspaceDiskProvenance(opts: { provRepo: ProvenanceRepository; workspaceDir: string; projectId: string; foldersConfig?: WorkspaceFolderConfig }): { renamed: number; deleted: number; reconciled: number } {
  const { provRepo, workspaceDir, projectId, foldersConfig } = opts, wsRoot = resolve(workspaceDir);
  const byFile = new Map<string, ProvenanceSpanRecord[]>(), lostLlm = new Map<string, ProvenanceSpanRecord[]>();
  for (const s of provRepo.listProjectSpans(projectId)) {
    if (s.filePath.startsWith('@ext/')) continue;
    const target = (s.status === 'DIRTY' || s.status === 'COMMITTED') ? byFile : (s.status === 'OVERWRITTEN' && s.authorType === 'LLM') ? lostLlm : null;
    if (!target) continue;
    const l = target.get(s.filePath) ?? []; l.push(s); target.set(s.filePath, l);
  }
  const activeKeys = new Set([...byFile.keys()].map((p) => provenancePathKey(p)));
  const missing: Array<{ rel: string; spans: ProvenanceSpanRecord[] }> = [], present: Array<{ rel: string; spans: ProvenanceSpanRecord[] }> = [];
  const humanHeavyKeys = new Set<string>(), driftedPresentKeys = new Set<string>();
  for (const [rel, spans] of byFile) {
    if (existsSync(join(wsRoot, rel))) {
      present.push({ rel, spans });
      const key = provenancePathKey(rel);
      if (spans.some((s) => s.authorType === 'HUMAN' && (s.turnId === 'human-disk-reconcile' || s.turnId === 'human-edit'))) humanHeavyKeys.add(key);
      else if ((() => { const t = readTextBounded(join(wsRoot, rel)); return t !== null && hasSpansDrifted(spans, t); })()) driftedPresentKeys.add(key);
    } else missing.push({ rel, spans });
  }
  const diskFiles = [...captureWorkspaceFileIndex(wsRoot, foldersConfig).keys()];
  const candidates = diskFiles.filter((p) => { const k = provenancePathKey(p); return !activeKeys.has(k) || humanHeavyKeys.has(k) || driftedPresentKeys.has(k); });
  const { matched, unmatchedOld } = matchRenamedPaths(wsRoot, missing, missing.length > 0 ? candidates : []);
  const humanAuthor = (filePath: string, ref?: ProvenanceSpanRecord): EditAuthorAttribution => ({ authorType: 'HUMAN', projectId, conversationNodeId: ref?.conversationNodeId ?? 'human-edit', turnId: 'human-disk-reconcile', filePath, costUsd: 0 });
  let renamed = 0, deleted = 0, reconciled = 0;
  for (const m of matched) {
    const existingLlm = provRepo.getFileSpans(projectId, m.newRel).filter((s) => s.authorType === 'LLM');
    provRepo.renameFileSpans(projectId, m.oldRel, m.newRel); renamed++;
    if (!m.exact || existingLlm.length > 0) {
      const moved = [...provRepo.getFileSpans(projectId, m.newRel, true).filter((s) => !(s.authorType === 'HUMAN' && (s.turnId === 'human-disk-reconcile' || s.turnId === 'human-edit'))), ...existingLlm];
      provRepo.replaceFileSpans(projectId, m.newRel, reconcileWithAst(moved, m.text, m.newRel, humanAuthor(m.newRel, moved[0])));
    }
  }
  for (const oldRel of unmatchedOld) { provRepo.markFileSpansDeleted(projectId, oldRel); deleted++; }
  const lostMissing = [...lostLlm.entries()].filter(([rel]) => !existsSync(join(wsRoot, rel))).map(([rel, spans]) => ({ rel, spans }));
  const recoverTargets = present.filter((p) => humanHeavyKeys.has(provenancePathKey(p.rel)) || driftedPresentKeys.has(provenancePathKey(p.rel))).map((p) => p.rel);
  for (const r of (lostMissing.length > 0 && recoverTargets.length > 0 ? matchRenamedPaths(wsRoot, lostMissing, recoverTargets).matched : [])) {
    const curLlm = provRepo.getFileSpans(projectId, r.newRel).filter((s) => s.authorType === 'LLM');
    const base = (lostLlm.get(r.oldRel) ?? []).map((s, i) => ({ ...s, id: `${s.id}-rec-${i}`, filePath: r.newRel, status: 'DIRTY' as const }));
    const m = curLlm[0];
    const gapAuthor: EditAuthorAttribution = m ? { authorType: 'LLM', projectId, conversationNodeId: m.conversationNodeId, turnId: m.turnId, filePath: r.newRel, provider: m.provider, requestedModelId: m.requestedModelId, modelId: m.modelId, upstreamProvider: m.upstreamProvider, apiKeyId: m.apiKeyId, memoryNodeIds: m.memoryNodeIds, costUsd: 0 } : humanAuthor(r.newRel, base[0]);
    provRepo.replaceFileSpans(projectId, r.newRel, reconcileWithAst([...base, ...curLlm], r.text, r.newRel, gapAuthor));
    reconciled++;
  }
  for (const item of present) {
    const text = readTextBounded(join(wsRoot, item.rel)), curSpans = provRepo.getFileSpans(projectId, item.rel);
    if (text === null || !hasSpansDrifted(curSpans, text)) continue;
    provRepo.replaceFileSpans(projectId, item.rel, reconcileWithAst(provRepo.getFileSpans(projectId, item.rel, true), text, item.rel, humanAuthor(item.rel, curSpans[0])));
    reconciled++;
  }
  return { renamed, deleted, reconciled };
}
