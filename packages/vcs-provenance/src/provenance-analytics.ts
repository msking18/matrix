/**
 * @fileoverview Line-level provenance blame projection and repository-wide
 * AI attribution analytics joining VCS spans with Code Survival ROI (F-10).
 */

import type {
  AuthorType,
  CodeSurvivalRoiReport,
  ProvenanceSpanRecord,
  ProvenanceStatus,
  UsageLedgerRecord,
} from '../../shared-types/src/index.ts';
import { computeCodeSurvivalRoi } from '../../metering/src/index.ts';
import { deduplicateActiveSpanLines } from './span-dedup.ts';

/** Per-line attribution projection used by the Matrix Blame & Provenance UI. */
export interface BlameLineEntry {
  /** 1-based line number within the target file. */
  lineNumber: number;
  /** Author category (`LLM`, `HUMAN`, `MIXED_REFACTOR`). */
  authorType: AuthorType;
  /** Resolved LLM model identifier, or `null` for human-authored lines. */
  modelId: string | null;
  /** Provider family, or `null` if unknown/human. */
  provider: string | null;
  /** Upstream compute host (e.g., `AWS Bedrock`) when routed. */
  upstreamProvider: string | null;
  /** Originating DAG conversation node identifier, or `null` if human. */
  conversationNodeId: string | null;
  /** Attributed USD cost of the originating provenance span. */
  costUsd: number;
  /** Enclosing AST symbol path (e.g., `AuthService.validateToken`). */
  astSymbolPath: string | null;
  /** Linked `.ag-memory-mcp` ADR/decision node IDs. */
  memoryNodeIds: string[];
}

/** Repository-wide code ownership composition and survival ROI summary. */
export interface RepositoryAttributionSummary {
  /** Total active (`DIRTY` or `COMMITTED`) lines tracked across the workspace. */
  totalTrackedLines: number;
  /** Composition breakdown grouped by resolved model and author type. */
  byModel: Array<{
    modelId: string;
    authorType: string;
    lines: number;
    sharePct: number;
    costUsd: number;
  }>;
  /** Ownership breakdown aggregated by top-level or 2-segment directory path. */
  byDirectory: Array<{
    directory: string;
    dominantModelId: string;
    totalLines: number;
    breakdownByModel: Record<string, number>;
  }>;
  /** Per-model Code Survival ROI metrics joined from usage ledger records. */
  survivalRoi: CodeSurvivalRoiReport[];
}

const ACTIVE_STATUSES = new Set<ProvenanceStatus>(['DIRTY', 'COMMITTED']);

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function getDirectoryBucket(filePath: string): string {
  const normalized = normalizePath(filePath);
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash <= 0) return '.';
  const segments = normalized.slice(0, lastSlash).split('/').filter((s) => s.length > 0);
  return segments.length === 0 ? '.' : segments.slice(0, 2).join('/');
}

function roundMetric(value: number, precision = 1e10): number {
  return Math.round(value * precision) / precision;
}

/**
 * Projects active (`DIRTY` or `COMMITTED`) provenance spans onto 1-based lines
 * `1..totalLines` for a file, defaulting uncovered lines to `HUMAN`.
 */
export function getFileBlameLines(
  filePath: string,
  totalLines: number,
  spans: ProvenanceSpanRecord[],
): BlameLineEntry[] {
  if (totalLines <= 0) return [];
  const target = normalizePath(filePath);
  const activeSpans = spans
    .filter((s) => ACTIVE_STATUSES.has(s.status) && normalizePath(s.filePath) === target)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const entries: BlameLineEntry[] = [];
  for (let lineNumber = 1; lineNumber <= totalLines; lineNumber++) {
    let matched: ProvenanceSpanRecord | null = null;
    for (let i = activeSpans.length - 1; i >= 0; i--) {
      if (lineNumber >= activeSpans[i].startLine && lineNumber <= activeSpans[i].endLine) {
        matched = activeSpans[i];
        break;
      }
    }
    entries.push(
      matched
        ? {
            lineNumber,
            authorType: matched.authorType,
            modelId: matched.modelId ?? null,
            provider: matched.provider ?? null,
            upstreamProvider: matched.upstreamProvider ?? null,
            conversationNodeId: matched.conversationNodeId ?? null,
            costUsd: matched.costUsd,
            astSymbolPath: matched.astSymbolPath ?? null,
            memoryNodeIds: [...matched.memoryNodeIds],
          }
        : {
            lineNumber,
            authorType: 'HUMAN',
            modelId: null,
            provider: null,
            upstreamProvider: null,
            conversationNodeId: null,
            costUsd: 0,
            astSymbolPath: null,
            memoryNodeIds: [],
          },
    );
  }
  return entries;
}

/**
 * Computes repository-wide model composition, directory-level ownership,
 * and joins per-model Code Survival ROI across `spans` and `usageRows`.
 */
export function computeRepositoryAttributionSummary(
  spans: ProvenanceSpanRecord[],
  usageRows: UsageLedgerRecord[],
): RepositoryAttributionSummary {
  const modelMap = new Map<string, { modelId: string; authorType: string; lines: number; costUsd: number }>();
  const dirMap = new Map<string, { totalLines: number; breakdownByModel: Record<string, number> }>();
  let totalTrackedLines = 0;

  for (const { span, ownedLines } of deduplicateActiveSpanLines(spans)) {
    const cost = Math.max(0, span.costUsd);
    if (ownedLines === 0 && cost === 0) continue;

    totalTrackedLines += ownedLines;
    const resolvedModelId = span.modelId ?? (span.authorType === 'HUMAN' ? 'human' : 'mixed-refactor');
    const modelKey = `${resolvedModelId}::${span.authorType}`;

    const mBucket = modelMap.get(modelKey) ?? { modelId: resolvedModelId, authorType: span.authorType, lines: 0, costUsd: 0 };
    mBucket.lines += ownedLines;
    mBucket.costUsd += cost;
    modelMap.set(modelKey, mBucket);

    const directory = getDirectoryBucket(span.filePath);
    const dBucket = dirMap.get(directory) ?? { totalLines: 0, breakdownByModel: {} };
    dBucket.totalLines += ownedLines;
    if (ownedLines > 0) {
      dBucket.breakdownByModel[resolvedModelId] = (dBucket.breakdownByModel[resolvedModelId] ?? 0) + ownedLines;
    }
    dirMap.set(directory, dBucket);
  }

  const byModel = [...modelMap.values()]
    .map((e) => ({
      modelId: e.modelId,
      authorType: e.authorType,
      lines: e.lines,
      sharePct: totalTrackedLines > 0 ? roundMetric((e.lines / totalTrackedLines) * 100, 100) : 0,
      costUsd: roundMetric(e.costUsd),
    }))
    .sort((a, b) => b.lines - a.lines || a.modelId.localeCompare(b.modelId));

  const byDirectory = [...dirMap.entries()]
    .map(([directory, b]) => {
      const top = Object.entries(b.breakdownByModel).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
      return {
        directory,
        dominantModelId: top[0]?.[0] ?? 'human',
        totalLines: b.totalLines,
        breakdownByModel: b.breakdownByModel,
      };
    })
    .sort((a, b) => b.totalLines - a.totalLines || a.directory.localeCompare(b.directory));

  return {
    totalTrackedLines,
    byModel,
    byDirectory,
    survivalRoi: computeCodeSurvivalRoi(usageRows, spans),
  };
}
