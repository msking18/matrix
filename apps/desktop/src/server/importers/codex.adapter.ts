/**
 * @fileoverview OpenAI Codex CLI session adapter (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  asObj, coalesceImportedTurns, inferProvider, normalizeWorkspacePath, num, readJsonlRecords, snippetTitle, str, truncateText, workspacePathsMatch,
  type ExternalConversationSummary, type ImportedGraphBundle, type ImportedNodeDraft, type ImportedTurnDraft,
} from './importer-types.ts';

const defaultCodexDir = (override?: string): string => resolve(override ?? join(homedir(), '.codex', 'sessions'));
const CODEX_PREAMBLE_RE = /^(?:#\s*AGENTS\.md instructions|<INSTRUCTIONS>|<environment_context>|<user_instructions>|<permissions instructions>|<collaboration_mode>)/i;

const isCodexInjectedPreamble = (text: string): boolean => CODEX_PREAMBLE_RE.test(text.trimStart());

function loadCodexSessionTitles(sessionsDir: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const idxPath of [join(dirname(sessionsDir), 'session_index.jsonl'), join(sessionsDir, 'session_index.jsonl')]) {
    if (!existsSync(idxPath)) continue;
    for (const rec of readJsonlRecords(idxPath)) {
      const id = str(rec.id), title = str(rec.thread_name) ?? str(rec.title);
      if (id && title) titles.set(id, title);
    }
  }
  return titles;
}

function findSessionIndexForFile(absPath: string): Map<string, string> {
  for (let dir = dirname(absPath), depth = 0; depth < 6; depth++) {
    if (existsSync(join(dir, 'session_index.jsonl'))) return loadCodexSessionTitles(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return new Map();
}

function walkJsonlFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walkJsonlFiles(full, out);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    }
  } catch { /* skip */ }
}

function extractCodexText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((item) => {
    if (typeof item === 'string') return item;
    const b = asObj(item);
    return str(b.text) ?? str(b.output_text) ?? str(b.input_text) ?? '';
  }).filter(Boolean).join('\n');
}

function parseArgs(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  try { return JSON.parse(raw); } catch { return raw; }
}

function lastAssistant(turns: ImportedTurnDraft[]): ImportedTurnDraft | undefined {
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === 'assistant') return turns[i];
  return undefined;
}

export function parseCodexConversation(filePath: string, opts?: { titleBySessionId?: ReadonlyMap<string, string> }): ImportedGraphBundle {
  const absPath = resolve(filePath), records = readJsonlRecords(absPath);
  let fallbackIso = new Date().toISOString();
  try { fallbackIso = statSync(absPath).mtime.toISOString(); } catch { /* ignore */ }
  let sessionId = basename(absPath, '.jsonl'), modelId: string | undefined, workspacePath: string | undefined;
  let createdAt: string | undefined, pendingReasoning = '';
  const turns: ImportedTurnDraft[] = [], callNames = new Map<string, string>();

  const ensureAssistant = (ts: string): ImportedTurnDraft => {
    const existing = lastAssistant(turns);
    if (existing && turns[turns.length - 1] === existing) return existing;
    const t: ImportedTurnDraft = {
      role: 'assistant', content: '', createdAt: ts,
      ...(pendingReasoning ? { reasoningText: pendingReasoning } : {}),
      ...(modelId ? { modelId } : {}), provider: inferProvider(modelId, 'openai'),
    };
    pendingReasoning = '';
    turns.push(t);
    return t;
  };

  for (const rec of records) {
    const recType = str(rec.type), ts = str(rec.timestamp) ?? str(rec.created_at) ?? fallbackIso;
    if (!createdAt) createdAt = ts;
    const p = rec.payload && typeof rec.payload === 'object' ? asObj(rec.payload) : rec;

    if (recType === 'session_meta' || recType === 'turn_context') {
      if (recType === 'session_meta') sessionId = str(p.id) ?? str(p.session_id) ?? sessionId;
      modelId = str(p.model) ?? modelId;
      workspacePath = normalizeWorkspacePath(str(p.cwd)) ?? workspacePath;
      continue;
    }
    if (recType === 'response_item') {
      const itemType = str(p.type), role = str(p.role);
      if (itemType === 'user_message' || (role === 'user' && (!itemType || itemType === 'message'))) {
        const text = extractCodexText(p.content ?? p.message ?? p.text).trim();
        if (text && !isCodexInjectedPreamble(text)) turns.push({ role: 'user', content: text, createdAt: ts });
      } else if (itemType === 'assistant_message' || (role === 'assistant' && (!itemType || itemType === 'message'))) {
        const text = extractCodexText(p.content ?? p.message ?? p.text);
        turns.push({
          role: 'assistant', content: text, createdAt: ts,
          ...(pendingReasoning ? { reasoningText: pendingReasoning } : {}),
          ...(modelId ? { modelId } : {}), provider: inferProvider(modelId, 'openai'),
        });
        pendingReasoning = '';
      } else if (itemType === 'reasoning') {
        const txt = extractCodexText(p.summary ?? p.content ?? p.text).trim();
        if (txt) pendingReasoning = pendingReasoning ? `${pendingReasoning}\n${txt}` : txt;
      } else if (itemType === 'function_call' || itemType === 'tool_call' || itemType === 'custom_tool_call') {
        const name = str(p.name) ?? str(p.tool_name) ?? 'tool', callId = str(p.call_id) ?? str(p.id);
        if (callId) callNames.set(callId, name);
        (ensureAssistant(ts).events ??= []).push({
          eventType: 'tool_start', toolName: name,
          payload: { ...(callId ? { callId } : {}), args: parseArgs(p.arguments ?? p.args ?? p.input) }, createdAt: ts,
        });
      } else if (itemType === 'function_call_output' || itemType === 'tool_output' || itemType === 'custom_tool_call_output') {
        const callId = str(p.call_id) ?? str(p.id);
        const outRaw = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
        const toolName = (callId ? callNames.get(callId) : undefined) ?? str(p.name);
        (ensureAssistant(ts).events ??= []).push({
          eventType: 'tool_result', ...(toolName ? { toolName } : {}),
          payload: { ...(callId ? { callId } : {}), output: truncateText(outRaw, 16384) }, createdAt: ts,
        });
      }
      continue;
    }
    if (recType === 'event_msg') {
      const evType = str(p.type);
      if (evType === 'token_count') {
        const info = asObj(p.info), usage = asObj(info.last_token_usage ?? info.total_token_usage ?? p.usage ?? p);
        const target = lastAssistant(turns);
        if (target) {
          const inp = num(usage.input_tokens) ?? num(usage.prompt_tokens);
          const out = num(usage.output_tokens) ?? num(usage.completion_tokens);
          const cached = num(usage.cached_input_tokens) ?? num(usage.cache_read_tokens);
          if (inp !== undefined) target.inputTokens = inp;
          if (out !== undefined) target.outputTokens = out;
          if (cached !== undefined) target.cacheReadTokens = cached;
        }
      } else if (evType === 'agent_reasoning' && str(p.text)) {
        const target = lastAssistant(turns);
        if (target && !target.reasoningText) target.reasoningText = str(p.text);
        else pendingReasoning = pendingReasoning ? `${pendingReasoning}\n${str(p.text)}` : str(p.text)!;
      } else if (evType === 'user_message' && str(p.message)) {
        const msg = str(p.message)!.trim();
        if (turns[turns.length - 1]?.role !== 'user' || turns[turns.length - 1]?.content !== msg) turns.push({ role: 'user', content: msg, createdAt: ts });
      } else if (evType === 'agent_message' && str(p.message)) {
        const msg = str(p.message)!;
        if (turns[turns.length - 1]?.role !== 'assistant' || turns[turns.length - 1]?.content !== msg) {
          turns.push({ role: 'assistant', content: msg, createdAt: ts, ...(modelId ? { modelId } : {}), provider: inferProvider(modelId, 'openai') });
        }
      }
    }
  }

  const titleMap = opts?.titleBySessionId ?? findSessionIndexForFile(absPath);
  const indexedTitle = titleMap.get(sessionId);
  const title = indexedTitle ? snippetTitle(indexedTitle, sessionId) : snippetTitle(turns.find((t) => t.role === 'user' && !isCodexInjectedPreamble(t.content))?.content, sessionId);
  const node: ImportedNodeDraft = {
    externalId: sessionId, title, role: 'planner', ...(modelId ? { modelId } : {}),
    provider: inferProvider(modelId, 'openai'), createdAt: createdAt ?? fallbackIso, turns: coalesceImportedTurns(turns),
  };
  return { source: 'codex', rootExternalId: sessionId, title, workspacePath, nodes: [node], edges: [] };
}

export function listCodexConversations(opts: { codexDir?: string; workspacePath?: string; limit?: number } = {}): ExternalConversationSummary[] {
  const sessionsDir = defaultCodexDir(opts.codexDir);
  const titleBySessionId = loadCodexSessionTitles(sessionsDir);
  const files: string[] = [];
  walkJsonlFiles(sessionsDir, files);
  const out: ExternalConversationSummary[] = [];
  for (const filePath of files) {
    const b = parseCodexConversation(filePath, { titleBySessionId });
    let mtime = new Date().toISOString();
    try { mtime = statSync(filePath).mtime.toISOString(); } catch { /* ignore */ }
    const turns = b.nodes[0]?.turns ?? [];
    out.push({
      source: 'codex', externalId: b.rootExternalId, title: b.title, workspacePath: b.workspacePath,
      ...(opts.workspacePath ? { matchesWorkspace: workspacePathsMatch(b.workspacePath, opts.workspacePath) } : {}),
      updatedAt: turns[turns.length - 1]?.createdAt ?? mtime, createdAt: b.nodes[0]?.createdAt ?? mtime,
      turnCount: turns.length, modelId: b.nodes[0]?.modelId, hasSubagents: false, filePath,
    });
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return opts.limit ? out.slice(0, opts.limit) : out;
}
