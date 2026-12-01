/**
 * @fileoverview Line-by-line Monaco Editor Provenance Gutter decoration builder
 * and click/hover Inspector Popover model (`F-13` & `docs/05` Section 3.3).
 */

import type { AuthorType, ProvenanceSpanRecord, ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import { PROVIDER_THEME_MAP } from '../dag/dag-node-builders.ts';

/** Merged vertical gutter pill decoration rendered in the Monaco Editor margin. */
export interface MonacoGutterDecoration {
  startLine: number;
  endLine: number;
  authorType: AuthorType;
  modelId: string | null;
  provider: ProviderId | null;
  themeColor: string;
  hoverLabel: string;
  spanId: string | null;
  status: ProvenanceSpanRecord['status'] | null;
  vcsRevisionId: string | null;
}

/** Rich Provenance Inspector Card payload opened when clicking or hovering an attributed line. */
export interface ProvenanceInspectorPopover {
  spanId: string;
  filePath: string;
  startLine: number;
  endLine: number;
  authorType: AuthorType;
  modelId: string | null;
  requestedModelId: string | null;
  wasSwapped: boolean;
  provider: ProviderId | null;
  upstreamProvider: string | null;
  apiKeyId: string | null;
  costUsd: number;
  astSymbolPath: string | null;
  status: ProvenanceSpanRecord['status'];
  vcsRevisionId: string | null;
  conversationNodeId: string;
  dagJumpTarget: { nodeId: string };
  linkedAdrs: Array<{ id: string; title: string }>;
}

/** Interactive Monaco Blame Gutter view-model for a single workspace file. */
export interface MonacoBlameGutterModel {
  filePath: string;
  decorations: MonacoGutterDecoration[];
  /** Returns inspector details for an attributed 1-based line, or `null` if unattributed/out of bounds. */
  inspectLine(lineNumber: number): ProvenanceInspectorPopover | null;
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveThemeColor(authorType: AuthorType, provider: ProviderId | null | undefined): string {
  if (authorType === 'HUMAN') return 'slate';
  return provider ? PROVIDER_THEME_MAP[provider] : 'slate';
}

function formatHoverLabel(span: ProvenanceSpanRecord | null): string {
  if (!span) return 'Human (untracked)';
  if (span.authorType === 'HUMAN') return 'Human';
  const modelLabel = span.modelId ?? 'mixed-refactor';
  const providerSuffix = span.provider ? ` (${span.provider})` : '';
  return `${modelLabel}${providerSuffix} • $${Math.max(0, span.costUsd).toFixed(4)}`;
}

function createDecoration(startLine: number, endLine: number, span: ProvenanceSpanRecord | null): MonacoGutterDecoration {
  if (!span) {
    return {
      startLine, endLine, authorType: 'HUMAN', modelId: null, provider: null,
      themeColor: 'slate', hoverLabel: formatHoverLabel(null), spanId: null,
      status: null, vcsRevisionId: null,
    };
  }
  const provider = span.provider ?? null;
  return {
    startLine, endLine, authorType: span.authorType, modelId: span.modelId ?? null, provider,
    themeColor: resolveThemeColor(span.authorType, provider), hoverLabel: formatHoverLabel(span), spanId: span.id,
    status: span.status, vcsRevisionId: span.vcsRevisionId ?? null,
  };
}

/**
 * Builds the Monaco Editor blame gutter decoration runs and line inspector lookup
 * for a file from active (`DIRTY` or `COMMITTED`) provenance spans.
 *
 * @param params - Target file path, line count, provenance spans, and optional ADR title map.
 * @returns Contiguous gutter decorations and `inspectLine` query handler.
 */
export function buildMonacoBlameGutter(params: {
  filePath: string;
  totalLines: number;
  spans: ProvenanceSpanRecord[];
  adrTitlesById?: Record<string, string>;
  lines?: readonly string[];
}): MonacoBlameGutterModel {
  const normalizedPath = normalizePath(params.filePath);
  const totalLines = Math.max(0, Math.floor(params.totalLines));

  const activeSpans = params.spans
    .filter((s) => (s.status === 'DIRTY' || s.status === 'COMMITTED') && normalizePath(s.filePath) === normalizedPath)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const lineWinners: Array<ProvenanceSpanRecord | null> = new Array(totalLines).fill(null);
  const decorations: MonacoGutterDecoration[] = [];

  if (totalLines > 0) {
    for (let line = 1; line <= totalLines; line += 1) {
      for (let i = activeSpans.length - 1; i >= 0; i -= 1) {
        const candidate = activeSpans[i]!;
        if (line >= candidate.startLine && line <= candidate.endLine) {
          lineWinners[line - 1] = candidate;
          break;
        }
      }
    }
    if (totalLines > 1 && !lineWinners[totalLines - 1] && lineWinners[totalLines - 2] && params.lines && params.lines[totalLines - 1] === '') {
      lineWinners[totalLines - 1] = lineWinners[totalLines - 2]!;
    }

    let runStart = 1;
    let runSpan = lineWinners[0] ?? null;
    for (let line = 2; line <= totalLines; line += 1) {
      const current = lineWinners[line - 1] ?? null;
      if ((current?.id ?? null) !== (runSpan?.id ?? null)) {
        decorations.push(createDecoration(runStart, line - 1, runSpan));
        runStart = line;
        runSpan = current;
      }
    }
    decorations.push(createDecoration(runStart, totalLines, runSpan));
  }

  return {
    filePath: normalizedPath,
    decorations,
    inspectLine(lineNumber: number): ProvenanceInspectorPopover | null {
      if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > totalLines) return null;
      const span = lineWinners[lineNumber - 1] ?? null;
      if (!span) return null;

      const requestedModelId = span.requestedModelId ?? null;
      const modelId = span.modelId ?? null;
      return {
        spanId: span.id,
        filePath: normalizedPath,
        startLine: span.startLine,
        endLine: span.endLine,
        authorType: span.authorType,
        modelId,
        requestedModelId,
        wasSwapped: Boolean(requestedModelId && modelId && requestedModelId !== modelId),
        provider: span.provider ?? null,
        upstreamProvider: span.upstreamProvider ?? null,
        apiKeyId: span.apiKeyId ?? null,
        costUsd: Math.max(0, span.costUsd),
        astSymbolPath: span.astSymbolPath ?? null,
        status: span.status,
        vcsRevisionId: span.vcsRevisionId ?? null,
        conversationNodeId: span.conversationNodeId,
        dagJumpTarget: { nodeId: span.conversationNodeId },
        linkedAdrs: span.memoryNodeIds.map((id) => ({ id, title: params.adrTitlesById?.[id] ?? id })),
      };
    },
  };
}
