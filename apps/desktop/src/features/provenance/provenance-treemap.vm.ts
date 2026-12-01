/**
 * @fileoverview Repository Provenance Treemap view-model builder aggregating active
 * (`DIRTY` and `COMMITTED`) code attribution spans by file, directory bucket, and model (`F-13`).
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AuthorType, ProvenanceSpanRecord, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import { deduplicateActiveSpanLines } from '../../../../../packages/vcs-provenance/src/index.ts';
import { PROVIDER_THEME_MAP } from '../dag/dag-node-builders.ts';

/** Optional disk-existence filter options for {@link buildRepositoryProvenanceTreemap}. */
export interface BuildProvenanceTreemapOptions {
  workspaceDir?: string;
  fileExists?: (filePath: string) => boolean;
}

/** File-level leaf node rendered inside the Repository Provenance Treemap. */
export interface TreemapLeafNode {
  filePath: string; totalLines: number; dominantAuthorType: AuthorType;
  dominantModelId: string; themeColor: string; costUsd: number; breakdownByModel: Record<string, number>;
}

/** Directory-level group node aggregating treemap leaf files by top-2 path segments. */
export interface TreemapDirectoryNode {
  directory: string; totalLines: number; dominantModelId: string;
  themeColor: string; costUsd: number; files: TreemapLeafNode[];
}

/** Complete Repository Provenance Treemap view-model payload for the Matrix UI. */
export interface RepositoryProvenanceTreemap {
  totalLines: number;
  totalCostUsd: number;
  missingOnDiskCount?: number;
  modelShares: Array<{
    modelId: string; authorType: AuthorType; lines: number; sharePct: number; costUsd: number; themeColor: string;
  }>;
  directories: TreemapDirectoryNode[];
}

interface OwnershipCounter {
  modelId: string; authorType: AuthorType; provider: ProviderId | null; lines: number; costUsd: number;
}
interface FileAccumulator {
  filePath: string; directory: string; totalLines: number; costUsd: number;
  breakdownByModel: Record<string, number>; ownership: Map<string, OwnershipCounter>;
}

const normalizePath = (filePath: string): string => filePath.replace(/\\/g, '/').replace(/^\.\//, '');
const roundMetric = (value: number, precision = 1e10): number => Math.round(value * precision) / precision;
const resolveThemeColor = (authorType: AuthorType, provider: ProviderId | null | undefined): string =>
  authorType === 'HUMAN' ? 'slate' : (provider ? PROVIDER_THEME_MAP[provider] : 'slate');

function getDirectoryBucket(normalizedPath: string): string {
  const lastSlash = normalizedPath.lastIndexOf('/');
  if (lastSlash <= 0) return '.';
  const segments = normalizedPath.slice(0, lastSlash).split('/').filter((s) => s.length > 0);
  return segments.length === 0 ? '.' : segments.slice(0, 2).join('/');
}

function addOwnership(
  map: Map<string, OwnershipCounter>, modelId: string, authorType: AuthorType,
  provider: ProviderId | null, lines: number, costUsd: number,
): void {
  const key = `${modelId}::${authorType}`;
  const current = map.get(key) ?? { modelId, authorType, provider, lines: 0, costUsd: 0 };
  if (!current.provider && provider) current.provider = provider;
  current.lines += lines; current.costUsd += costUsd;
  map.set(key, current);
}

function pickDominant(map: Map<string, OwnershipCounter>): OwnershipCounter {
  const sorted = [...map.values()].sort((a, b) => b.lines - a.lines || a.modelId.localeCompare(b.modelId));
  return sorted[0] ?? { modelId: 'human', authorType: 'HUMAN', provider: null, lines: 0, costUsd: 0 };
}

function createDiskChecker(options?: BuildProvenanceTreemapOptions): ((filePath: string) => boolean) | null {
  if (!options?.fileExists && !options?.workspaceDir) return null;
  const cache = new Map<string, boolean>();
  return (normalizedPath: string): boolean => {
    const cached = cache.get(normalizedPath);
    if (cached !== undefined) return cached;
    let present = true;
    try {
      if (options.fileExists) present = Boolean(options.fileExists(normalizedPath));
      else if (options.workspaceDir) {
        present = normalizedPath.startsWith('@ext/') ? true : existsSync(resolve(options.workspaceDir, normalizedPath));
      }
    } catch { present = false; }
    cache.set(normalizedPath, present);
    return present;
  };
}

/**
 * Builds the Repository Provenance Treemap view-model from active (`DIRTY` or `COMMITTED`)
 * provenance spans, optionally filtering out ghost files missing on disk without DB mutation.
 */
export function buildRepositoryProvenanceTreemap(
  spans: ProvenanceSpanRecord[],
  options?: BuildProvenanceTreemapOptions,
): RepositoryProvenanceTreemap {
  const diskCheck = createDiskChecker(options);
  const missingFiles = new Set<string>();
  const filteredSpans = diskCheck
    ? spans.filter((span) => {
        if (span.status !== 'DIRTY' && span.status !== 'COMMITTED') return false;
        const norm = normalizePath(span.filePath);
        if (diskCheck(norm)) return true;
        missingFiles.add(norm);
        return false;
      })
    : spans;

  const repoOwnership = new Map<string, OwnershipCounter>();
  const fileMap = new Map<string, FileAccumulator>();
  const dirOwnership = new Map<string, Map<string, OwnershipCounter>>();
  let totalLines = 0;
  let totalCostUsd = 0;

  for (const { span, ownedLines } of deduplicateActiveSpanLines(filteredSpans)) {
    const cost = Math.max(0, span.costUsd);
    if (ownedLines === 0 && cost === 0) continue;

    const filePath = normalizePath(span.filePath);
    const directory = getDirectoryBucket(filePath);
    const modelId = span.modelId ?? (span.authorType === 'HUMAN' ? 'human' : 'mixed-refactor');
    const provider = span.provider ?? null;

    totalLines += ownedLines;
    totalCostUsd += cost;
    addOwnership(repoOwnership, modelId, span.authorType, provider, ownedLines, cost);

    const fileAcc = fileMap.get(filePath) ?? {
      filePath, directory, totalLines: 0, costUsd: 0, breakdownByModel: {}, ownership: new Map<string, OwnershipCounter>(),
    };
    fileAcc.totalLines += ownedLines;
    fileAcc.costUsd += cost;
    if (ownedLines > 0) fileAcc.breakdownByModel[modelId] = (fileAcc.breakdownByModel[modelId] ?? 0) + ownedLines;
    addOwnership(fileAcc.ownership, modelId, span.authorType, provider, ownedLines, cost);
    fileMap.set(filePath, fileAcc);

    const dirMap = dirOwnership.get(directory) ?? new Map<string, OwnershipCounter>();
    addOwnership(dirMap, modelId, span.authorType, provider, ownedLines, cost);
    dirOwnership.set(directory, dirMap);
  }

  const filesByDir = new Map<string, TreemapLeafNode[]>();
  for (const fileAcc of fileMap.values()) {
    const dominant = pickDominant(fileAcc.ownership);
    const leaf: TreemapLeafNode = {
      filePath: fileAcc.filePath, totalLines: fileAcc.totalLines, dominantAuthorType: dominant.authorType,
      dominantModelId: dominant.modelId, themeColor: resolveThemeColor(dominant.authorType, dominant.provider),
      costUsd: roundMetric(fileAcc.costUsd), breakdownByModel: fileAcc.breakdownByModel,
    };
    const list = filesByDir.get(fileAcc.directory) ?? [];
    list.push(leaf);
    filesByDir.set(fileAcc.directory, list);
  }

  const directories: TreemapDirectoryNode[] = [...filesByDir.entries()]
    .map(([directory, files]) => {
      files.sort((a, b) => b.totalLines - a.totalLines || a.filePath.localeCompare(b.filePath));
      const dominant = pickDominant(dirOwnership.get(directory) ?? new Map());
      return {
        directory, totalLines: files.reduce((sum, f) => sum + f.totalLines, 0),
        dominantModelId: dominant.modelId, themeColor: resolveThemeColor(dominant.authorType, dominant.provider),
        costUsd: roundMetric(files.reduce((sum, f) => sum + f.costUsd, 0)), files,
      };
    })
    .sort((a, b) => b.totalLines - a.totalLines || a.directory.localeCompare(b.directory));

  const modelShares = [...repoOwnership.values()]
    .map((entry) => ({
      modelId: entry.modelId, authorType: entry.authorType, lines: entry.lines,
      sharePct: totalLines > 0 ? roundMetric((entry.lines / totalLines) * 100, 100) : 0,
      costUsd: roundMetric(entry.costUsd), themeColor: resolveThemeColor(entry.authorType, entry.provider),
    }))
    .sort((a, b) => b.lines - a.lines || a.modelId.localeCompare(b.modelId));

  return {
    totalLines, totalCostUsd: roundMetric(totalCostUsd),
    ...(diskCheck ? { missingOnDiskCount: missingFiles.size } : {}),
    modelShares, directories,
  };
}
