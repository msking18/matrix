/**
 * @fileoverview Headless CLI command handlers for `matrix blame` and `matrix stats`
 * formatting line-level provenance attribution and Code Survival ROI reports.
 */

import type { ProvenanceSpanRecord, UsageLedgerRecord } from '../../../../packages/shared-types/src/index.ts';
import {
  computeRepositoryAttributionSummary,
  getFileBlameLines,
  normalizeProvenancePath,
} from '../../../../packages/vcs-provenance/src/index.ts';
import type {
  BlameLineEntry,
  RepositoryAttributionSummary,
} from '../../../../packages/vcs-provenance/src/index.ts';

/** Input parameters for {@link runMatrixBlameCommand}. */
export interface BlameCommandParams {
  /** Workspace-relative or absolute path of the file being inspected. */
  filePath: string;
  /** Full UTF-8 text content of the file. */
  fileContent: string;
  /** Available provenance spans for the project. */
  spans: ProvenanceSpanRecord[];
  /** Optional workspace root directory used to normalize absolute/Windows paths. */
  workspaceDir?: string;
}

/** Structured output returned by {@link runMatrixBlameCommand}. */
export interface BlameCommandResult {
  /** Formatted terminal table showing line-by-line attribution. */
  output: string;
  /** Projected per-line attribution records. */
  lines: BlameLineEntry[];
}

/** Input parameters for {@link runMatrixStatsCommand}. */
export interface StatsCommandParams {
  /** Project identifier displayed in the report header. */
  projectId: string;
  /** Provenance spans recorded in the workspace. */
  spans: ProvenanceSpanRecord[];
  /** Usage ledger rows recorded for FinOps ROI calculation. */
  usageRows: UsageLedgerRecord[];
}

/** Structured output returned by {@link runMatrixStatsCommand}. */
export interface StatsCommandResult {
  /** Formatted terminal summary report. */
  output: string;
  /** Computed repository attribution and Code Survival ROI summary. */
  summary: RepositoryAttributionSummary;
}

function formatAlignedRows(headers: string[], rows: string[][], keepLastUnpadded: boolean): string[] {
  const allRows = [headers, ...rows];
  const colCount = headers.length;
  const widths = Array.from({ length: colCount }, (_, colIdx) =>
    allRows.reduce((max, row) => Math.max(max, (row[colIdx] ?? '').length), 0),
  );

  return allRows.map((row) =>
    row
      .map((cell, idx) => {
        if (keepLastUnpadded && idx === colCount - 1) return cell;
        return cell.padEnd(widths[idx]);
      })
      .join(' | '),
  );
}

/**
 * Formats line-by-line provenance blame output for a single source file,
 * combining model attribution, USD cost, DAG node ID, and enclosing AST symbol.
 */
export function runMatrixBlameCommand(params: BlameCommandParams): BlameCommandResult {
  const normalizedPath = normalizeProvenancePath(params.workspaceDir ?? process.cwd(), params.filePath) || params.filePath;
  const normalizedContent = params.fileContent.replace(/\r?\n$/, '');
  const rawLines = params.fileContent.length === 0 ? [] : normalizedContent.split(/\r?\n/);
  const lines = getFileBlameLines(normalizedPath, rawLines.length, params.spans);

  if (lines.length === 0) {
    return {
      output: `File: ${normalizedPath} (0 lines)\n(empty file)`,
      lines,
    };
  }

  const headers = ['Line', 'Author', 'Cost', 'DAG Node', 'AST Symbol', 'Source'];
  const rows = lines.map((entry) => {
    const authorLabel = entry.modelId ?? (entry.authorType === 'HUMAN' ? 'HUMAN' : entry.authorType);
    return [
      String(entry.lineNumber),
      authorLabel,
      `$${entry.costUsd.toFixed(4)}`,
      entry.conversationNodeId ?? '-',
      entry.astSymbolPath ?? '-',
      rawLines[entry.lineNumber - 1] ?? '',
    ];
  });

  const formatted = formatAlignedRows(headers, rows, true);
  return {
    output: [`File: ${normalizedPath} (${lines.length} lines)`, ...formatted].join('\n'),
    lines,
  };
}

/**
 * Computes and formats repository-wide AI attribution stats including total tracked
 * lines, model composition percentages, directory ownership, and Code Survival ROI.
 */
export function runMatrixStatsCommand(params: StatsCommandParams): StatsCommandResult {
  const summary = computeRepositoryAttributionSummary(params.spans, params.usageRows);
  const out: string[] = [
    `Matrix Stats — Project: ${params.projectId}`,
    `Total Tracked Lines: ${summary.totalTrackedLines}`,
    '',
    'Model Composition Breakdown:',
  ];

  if (summary.byModel.length === 0) {
    out.push('  (no tracked spans)');
  } else {
    const modelRows = summary.byModel.map((m) => [
      m.modelId,
      m.authorType,
      String(m.lines),
      `${m.sharePct.toFixed(2)}%`,
      `$${m.costUsd.toFixed(4)}`,
    ]);
    out.push(...formatAlignedRows(['Model', 'Author Type', 'Lines', 'Share %', 'Cost'], modelRows, false));
  }

  out.push('', 'Directory Ownership:');
  if (summary.byDirectory.length === 0) {
    out.push('  (no directory ownership data)');
  } else {
    const dirRows = summary.byDirectory.map((d) => [
      d.directory,
      String(d.totalLines),
      d.dominantModelId,
      Object.entries(d.breakdownByModel)
        .map(([model, count]) => `${model}:${count}`)
        .join(', '),
    ]);
    out.push(...formatAlignedRows(['Directory', 'Lines', 'Dominant Model', 'Breakdown'], dirRows, true));
  }

  out.push('', 'Code Survival ROI:');
  if (summary.survivalRoi.length === 0) {
    out.push('  (no usage or survival ROI data)');
  } else {
    const roiRows = summary.survivalRoi.map((r) => [
      r.modelId,
      `$${r.totalSpendUsd.toFixed(4)}`,
      String(r.survivingLines),
      `${(r.survivalRate * 100).toFixed(1)}%`,
      r.costPerSurvivingLineUsd === null ? 'N/A' : `$${r.costPerSurvivingLineUsd.toFixed(4)}`,
      `${(r.deadEndWasteRatio * 100).toFixed(1)}%`,
    ]);
    out.push(
      ...formatAlignedRows(
        ['Model', 'Spend', 'Surviving Lines', 'Survival %', '$/Line', 'Dead-End Waste %'],
        roiRows,
        false,
      ),
    );
  }

  return {
    output: out.join('\n'),
    summary,
  };
}
