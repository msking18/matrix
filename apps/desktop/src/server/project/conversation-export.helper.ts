/**
 * @fileoverview Conversation export (Markdown / JSON with tool calls & costs) and reproducible
 * `benchmarks/local-eval/tasks/<slug>/` snapshot exporter with DLP secret scrubbing.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { PersistedTurnView } from '../../ipc/harness-contracts.ts';

export type ConversationExportFormat = 'markdown' | 'json' | 'eval';

export interface ConversationExportInput {
  mode: 'project' | 'quick_chat';
  format: ConversationExportFormat;
  id: string;
  title: string;
  phase?: string;
  provider?: string;
  modelId?: string;
  workspaceDir?: string;
  turns: PersistedTurnView[];
  evalOptions?: {
    slug?: string;
    category?: string;
    difficulty?: 'easy' | 'medium' | 'hard';
    verifyCommand?: string;
    evalBaseDir?: string;
  };
}

export interface ConversationExportResult {
  format: ConversationExportFormat;
  filename: string;
  content?: string;
  savedDir?: string;
  filesWritten?: string[];
  totals: {
    turns: number;
    toolCalls: number;
    failedToolCalls: number;
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    totalTokens: number;
    costUsd: number;
  };
}

const DEFAULT_DLP = new DlpSecretFirewall();
const SENSITIVE_NAME_RE = /^(?:\.env(?:\..+)?|.+\.(?:pem|key|p12|pfx))$/i;

function slugify(raw: string, fallback = 'exported-task'): string {
  const s = String(raw || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return s && /^[a-z0-9]/.test(s) ? s : fallback;
}

const pos = (...vals: unknown[]): number => {
  for (const v of vals) { const n = Number(v); if (Number.isFinite(n) && n > 0) return n; }
  return 0;
};

function extractTurnMetrics(t: PersistedTurnView, rawEvents: NonNullable<PersistedTurnView['events']>) {
  let tc: Record<string, unknown> = {}, cu: Record<string, unknown> = {}, hasTc = false, hasCu = false;
  for (let i = rawEvents.length - 1; i >= 0 && (!hasTc || !hasCu); i -= 1) {
    const e = rawEvents[i], p = (e?.payload ?? {}) as Record<string, unknown>;
    if (!hasTc && (e?.eventType === 'turn_completed' || (e?.eventType === 'status' && p.streamEventType === 'turn_completed'))) { tc = p; hasTc = true; }
    if (!hasCu && e?.eventType === 'status' && p.state === 'CONTEXT_USAGE') { cu = p; hasCu = true; }
  }
  const tw = t as unknown as { cachedReadTokens?: number; tokens?: number; reasoning?: string };
  const inT = pos(t.inputTokens, tc.inputTokens, cu.inputTokens), outT = pos(t.outputTokens, tc.outputTokens, cu.outputTokens);
  const cRead = pos(tw.cachedReadTokens, tc.cachedReadTokens, cu.cachedReadTokens);
  const tot = pos(t.totalTokens, tw.tokens, tc.totalTokens, cu.totalTokens) || (inT + outT);
  const cost = pos(t.costUsd, tc.costUsd, cu.costUsd);
  const rawReasoning = t.reasoningText || tw.reasoning || (typeof tc.reasoningText === 'string' ? tc.reasoningText : '');
  return { inT, outT, cRead, tot, cost, rawReasoning };
}

function computeStatsAndEvents(turns: PersistedTurnView[], dlp: DlpSecretFirewall) {
  let toolCalls = 0;
  let failedToolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  const touchedFiles = new Set<string>();

  const normalizedTurns = turns.map((t, idx) => {
    const rawEvents = Array.isArray(t.events) ? t.events : [];
    const { inT, outT, cRead, tot, cost, rawReasoning } = extractTurnMetrics(t, rawEvents);
    inputTokens += inT; outputTokens += outT; cachedReadTokens += cRead; totalTokens += tot; costUsd += cost;
    const events = rawEvents.map((ev) => {
      const p = (ev?.payload ?? {}) as Record<string, unknown>;
      if (ev.eventType === 'tool_start') toolCalls += 1;
      if (ev.eventType === 'tool_result' && (p.ok === false || Boolean(p.error))) failedToolCalls += 1;
      if (typeof p.editedFile === 'string' && p.editedFile.trim()) touchedFiles.add(p.editedFile.trim());
      if (typeof p.filePath === 'string' && p.filePath.trim()) touchedFiles.add(p.filePath.trim());
      return { eventType: ev.eventType, createdAt: ev.createdAt, payload: JSON.parse(dlp.scrub(JSON.stringify(p)).sanitizedText) as Record<string, unknown> };
    });
    for (const fp of Array.isArray((t as unknown as { files?: string[] }).files) ? (t as unknown as { files?: string[] }).files! : []) if (typeof fp === 'string' && fp.trim()) touchedFiles.add(fp.trim());
    return {
      index: idx, id: t.id, role: t.role, status: t.status, provider: t.provider, modelId: t.modelId, createdAt: t.createdAt,
      content: dlp.scrub(String(t.content || '')).sanitizedText,
      reasoning: rawReasoning ? dlp.scrub(String(rawReasoning)).sanitizedText : undefined,
      inputTokens: inT, outputTokens: outT, cachedReadTokens: cRead, totalTokens: tot, costUsd: cost, events,
    };
  });
  return {
    normalizedTurns, touchedFiles: [...touchedFiles].sort(),
    totals: { turns: turns.length, toolCalls, failedToolCalls, inputTokens, outputTokens, cachedReadTokens, totalTokens, costUsd: Number(costUsd.toFixed(6)) },
  };
}

/** Formats a conversation transcript as readable Markdown with collapsible tool calls and costs. */
export function formatConversationMarkdown(input: ConversationExportInput, dlp: DlpSecretFirewall = DEFAULT_DLP): ConversationExportResult {
  const { normalizedTurns, totals } = computeStatsAndEvents(input.turns, dlp);
  const lines: string[] = [
    `# ${dlp.scrub(input.title || input.id).sanitizedText}`,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Mode | ${input.mode} |`,
    `| ID | \`${input.id}\` |`,
    ...(input.phase ? [`| Tag | ${input.phase} |`] : []),
    ...(input.provider || input.modelId ? [`| Model | ${input.provider || '-'} / ${input.modelId || '-'} |`] : []),
    `| Turns | ${totals.turns} |`,
    `| Tool Calls | ${totals.toolCalls} (${totals.failedToolCalls} failed) |`,
    `| Tokens | ${totals.totalTokens.toLocaleString()} (in ${totals.inputTokens.toLocaleString()} / out ${totals.outputTokens.toLocaleString()} / cache ${totals.cachedReadTokens.toLocaleString()}) |`,
    `| Cost | $${totals.costUsd.toFixed(4)} |`,
    `| Exported | ${new Date().toISOString()} |`,
    '',
    '---',
    '',
  ];

  for (const t of normalizedTurns) {
    const label = t.role === 'user' ? 'User' : t.role === 'assistant' ? `Assistant (${t.provider || '-'} / ${t.modelId || '-'})` : 'System';
    lines.push(`## Turn ${t.index + 1} — ${label}`);
    if (t.role === 'assistant') {
      lines.push(`*Status:* \`${t.status}\` · *Tokens:* ${t.totalTokens.toLocaleString()} · *Cost:* $${t.costUsd.toFixed(4)}`);
      lines.push('');
    }
    if (t.content.trim()) {
      lines.push(t.content);
      lines.push('');
    }
    const toolEvs = t.events.filter((e) => e.eventType === 'tool_start' || e.eventType === 'tool_result' || e.eventType === 'tool_diff');
    if (toolEvs.length > 0) {
      lines.push(`<details><summary>Tool calls (${toolEvs.filter((e) => e.eventType === 'tool_start').length})</summary>`);
      lines.push('');
      for (const ev of toolEvs) {
        const p = ev.payload;
        if (ev.eventType === 'tool_start') {
          const rawArgs = JSON.stringify(p.arguments ?? p.args ?? {});
          const preview = rawArgs.length > 400 ? `${rawArgs.slice(0, 400)}...` : rawArgs;
          lines.push(`- **Call** \`${String(p.toolName || 'tool')}\`: \`${preview}\``);
        } else if (ev.eventType === 'tool_result') {
          const ok = p.ok !== false && !p.error;
          const detail = [p.editedFile ? `\`${String(p.editedFile)}\`` : '', p.error ? String(p.error).slice(0, 240) : ''].filter(Boolean).join(' ');
          lines.push(detail ? `  - *Result* (${ok ? 'ok' : 'error'}): ${detail}` : `  - *Result* (${ok ? 'ok' : 'error'})`);
        } else if (ev.eventType === 'tool_diff' && p.diffText) {
          lines.push('```diff');
          lines.push(String(p.diffText).slice(0, 2400));
          lines.push('```');
        }
      }
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }

  return { format: 'markdown', filename: `${slugify(input.title || input.id)}.md`, content: lines.join('\n'), totals };
}

/** Formats a conversation transcript as structured JSON (`matrix.conversation.v1`). */
export function formatConversationJson(input: ConversationExportInput, dlp: DlpSecretFirewall = DEFAULT_DLP): ConversationExportResult {
  const { normalizedTurns, touchedFiles, totals } = computeStatsAndEvents(input.turns, dlp);
  const doc = {
    schemaVersion: 'matrix.conversation.v1',
    exportedAt: new Date().toISOString(),
    conversation: {
      id: input.id,
      mode: input.mode,
      title: dlp.scrub(input.title || input.id).sanitizedText,
      ...(input.phase ? { phase: input.phase } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
    },
    totals,
    touchedFiles,
    turns: normalizedTurns,
  };
  return { format: 'json', filename: `${slugify(input.title || input.id)}.json`, content: JSON.stringify(doc, null, 2), totals };
}

function resolveEvalBaseDir(input: ConversationExportInput): string {
  if (input.evalOptions?.evalBaseDir?.trim()) return resolve(input.evalOptions.evalBaseDir.trim());
  if (input.workspaceDir && existsSync(join(input.workspaceDir, 'benchmarks', 'local-eval'))) {
    return join(input.workspaceDir, 'benchmarks', 'local-eval');
  }
  if (existsSync(join(process.cwd(), 'benchmarks', 'local-eval'))) {
    return join(process.cwd(), 'benchmarks', 'local-eval');
  }
  return join(input.workspaceDir || process.cwd(), 'benchmarks', 'local-eval');
}

/** Writes a reproducible eval snapshot (`task.json`, `snapshot.json`, `repo/`, `hidden.test.ts`). */
export function exportConversationEvalSnapshot(input: ConversationExportInput, dlp: DlpSecretFirewall = DEFAULT_DLP): ConversationExportResult {
  const { normalizedTurns, touchedFiles, totals } = computeStatsAndEvents(input.turns, dlp);
  const slug = slugify(input.evalOptions?.slug || input.title || input.id);
  const taskDir = join(resolveEvalBaseDir(input), 'tasks', slug);
  const repoDir = join(taskDir, 'repo');
  mkdirSync(repoDir, { recursive: true });

  const firstUser = normalizedTurns.find((t) => t.role === 'user')?.content || `Replay conversation ${input.title || input.id}`;
  const taskSpec = {
    id: slug,
    title: dlp.scrub(input.title || slug).sanitizedText,
    category: (input.evalOptions?.category || 'conversation-snapshot').trim() || 'conversation-snapshot',
    difficulty: input.evalOptions?.difficulty || 'medium',
    prompt: firstUser.slice(0, 4000),
    ...(input.evalOptions?.verifyCommand?.trim() ? { verifyCommand: input.evalOptions.verifyCommand.trim() } : {}),
  };

  const copiedFiles: string[] = [];
  if (input.workspaceDir) {
    const wsRoot = resolve(input.workspaceDir);
    for (const rel of touchedFiles.slice(0, 50)) {
      if (rel.startsWith('@ext/') || isAbsolute(rel) || SENSITIVE_NAME_RE.test(basename(rel))) continue;
      const srcAbs = resolve(wsRoot, rel);
      const check = relative(wsRoot, srcAbs);
      if (!check || check.startsWith('..') || isAbsolute(check) || !existsSync(srcAbs)) continue;
      try {
        const st = statSync(srcAbs);
        if (!st.isFile() || st.size > 512 * 1024) continue;
        const buf = readFileSync(srcAbs);
        if (buf.subarray(0, Math.min(4096, buf.length)).includes(0)) continue;
        const destAbs = join(repoDir, rel);
        mkdirSync(dirname(destAbs), { recursive: true });
        writeFileSync(destAbs, dlp.scrub(buf.toString('utf8')).sanitizedText, 'utf8');
        copiedFiles.push(rel);
      } catch { /* skip unreadable files */ }
    }
  }

  const snapshot = {
    schemaVersion: 'matrix.eval-snapshot.v1',
    exportedAt: new Date().toISOString(),
    taskId: slug,
    source: { mode: input.mode, id: input.id, title: taskSpec.title, provider: input.provider ?? null, modelId: input.modelId ?? null },
    trajectory: {
      status: normalizedTurns.at(-1)?.status || 'UNKNOWN',
      steps: normalizedTurns.filter((t) => t.role === 'assistant').length,
      toolCalls: totals.toolCalls,
      failedToolCalls: totals.failedToolCalls,
      remindersFired: 0,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      totalTokens: totals.totalTokens,
      costUsd: totals.costUsd,
    },
    copiedFiles,
    touchedFiles,
    turns: normalizedTurns,
  };

  const verifyLines = [
    "import assert from 'node:assert/strict';",
    "import { existsSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { test } from 'node:test';",
    '',
    `test('snapshot ${slug} preserves expected workspace files', () => {`,
    `  const expected = ${JSON.stringify(copiedFiles)};`,
    '  for (const rel of expected) {',
    '    assert.equal(existsSync(join(process.cwd(), rel)), true, `Missing ${rel}`);',
    '  }',
    '});',
    '',
  ];

  writeFileSync(join(taskDir, 'task.json'), JSON.stringify(taskSpec, null, 2), 'utf8');
  writeFileSync(join(taskDir, 'snapshot.json'), JSON.stringify(snapshot, null, 2), 'utf8');
  writeFileSync(join(taskDir, 'hidden.test.ts'), verifyLines.join('\n'), 'utf8');

  return {
    format: 'eval',
    filename: slug,
    savedDir: taskDir,
    filesWritten: ['task.json', 'snapshot.json', 'hidden.test.ts', ...copiedFiles.map((f) => `repo/${f}`)],
    totals,
  };
}
