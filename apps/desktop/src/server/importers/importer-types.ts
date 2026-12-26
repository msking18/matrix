/**
 * @fileoverview Shared types and pure path/JSONL helpers for external conversation importers.
 */
import { readFileSync } from 'node:fs';

export type ExternalSourceId = 'antigravity' | 'claude-code' | 'codex';

export interface ExternalConversationSummary {
  source: ExternalSourceId; externalId: string; title: string;
  workspacePath?: string; matchesWorkspace?: boolean;
  updatedAt: string; createdAt?: string;
  turnCount: number; modelId?: string; hasSubagents?: boolean; filePath: string;
}

export interface ImportedTurnEventDraft {
  eventType: 'tool_start' | 'tool_result' | 'thought_delta';
  toolName?: string; payload: Record<string, unknown>; createdAt: string;
}

export interface ImportedTurnDraft {
  role: 'user' | 'assistant' | 'system'; content: string; reasoningText?: string;
  modelId?: string; provider?: string; createdAt: string;
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number;
  events?: ImportedTurnEventDraft[];
}

export interface ImportedNodeDraft {
  externalId: string; parentExternalId?: string; title: string;
  role: 'planner' | 'coder' | 'reviewer' | 'debugger';
  modelId?: string; provider?: string; createdAt: string; turns: ImportedTurnDraft[];
}

export interface ImportedGraphBundle {
  source: ExternalSourceId; rootExternalId: string; title: string; workspacePath?: string;
  nodes: ImportedNodeDraft[];
  edges: Array<{ fromExternalId: string; toExternalId: string; edgeType: 'SEQUENTIAL' | 'HOT_SWAP_HANDOFF' | 'ARENA_FORK' }>;
}

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
export const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export function normalizeWorkspacePath(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  if (/^file:\/\//i.test(value)) {
    value = value.replace(/^file:\/\//i, '');
    try { value = decodeURIComponent(value); } catch { /* keep raw */ }
    if (/^\/[a-zA-Z]:/.test(value)) value = value.slice(1);
  }
  value = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return (/^[a-z]:/.test(value) ? value[0].toUpperCase() + value.slice(1) : value) || undefined;
}

export const workspacePathsMatch = (a?: string, b?: string): boolean => {
  const na = normalizeWorkspacePath(a), nb = normalizeWorkspacePath(b);
  return Boolean(na && nb && na.toLowerCase() === nb.toLowerCase());
};

export const snippetTitle = (text: string | undefined, fallback: string, maxLen = 80): string => {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  return !clean ? fallback : clean.length <= maxLen ? clean : `${clean.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
};

export const truncateText = (text: string, maxLen = 16384): string =>
  text.length <= maxLen ? text : `${text.slice(0, maxLen)}\n...[truncated]`;

export function inferProvider(modelId?: string, fallback?: string): string | undefined {
  const m = (modelId ?? '').toLowerCase();
  if (m.includes('gemini')) return 'gemini';
  if (m.includes('claude')) return 'anthropic';
  if (/^(gpt|o1|o3|o4|codex)|openai/.test(m)) return 'openai';
  return fallback;
}

export function readJsonlRecords(filePath: string): Array<Record<string, unknown>> {
  let raw: string;
  try { raw = readFileSync(filePath, 'utf8'); } catch { return []; }
  const out: Array<Record<string, unknown>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { const p = JSON.parse(t); if (p && typeof p === 'object' && !Array.isArray(p)) out.push(p as Record<string, unknown>); } catch { /* skip */ }
  }
  return out;
}

const joinNonEmpty = (a?: string, b?: string): string => {
  const ta = (a ?? '').trim();
  const tb = (b ?? '').trim();
  if (ta && tb) return `${ta}\n\n${tb}`;
  return ta || tb;
};

const sumOpt = (a?: number, b?: number): number | undefined => {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
};

/**
 * Coalesces consecutive `assistant` step drafts (e.g., blank tool-call hops followed by
 * a final reply) into single multi-step assistant turns while preserving role boundaries.
 */
export function coalesceImportedTurns(turns: ImportedTurnDraft[]): ImportedTurnDraft[] {
  const out: ImportedTurnDraft[] = [];
  for (const raw of turns) {
    const prev = out[out.length - 1];
    if (raw.role === 'assistant' && prev?.role === 'assistant') {
      const mergedContent = joinNonEmpty(prev.content, raw.content);
      const mergedReasoning = joinNonEmpty(prev.reasoningText, raw.reasoningText);
      const events = [...(prev.events ?? []), ...(raw.events ?? [])];
      const inTok = sumOpt(prev.inputTokens, raw.inputTokens);
      const outTok = sumOpt(prev.outputTokens, raw.outputTokens);
      const cacheTok = sumOpt(prev.cacheReadTokens, raw.cacheReadTokens);
      prev.content = mergedContent;
      if (mergedReasoning) prev.reasoningText = mergedReasoning;
      if (events.length) prev.events = events;
      if (inTok !== undefined) prev.inputTokens = inTok;
      if (outTok !== undefined) prev.outputTokens = outTok;
      if (cacheTok !== undefined) prev.cacheReadTokens = cacheTok;
      if (raw.modelId) prev.modelId = raw.modelId;
      if (raw.provider) prev.provider = raw.provider;
      continue;
    }
    out.push({
      ...raw,
      ...(raw.events ? { events: [...raw.events] } : {}),
    });
  }
  return out;
}
