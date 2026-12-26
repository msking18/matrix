/**
 * @fileoverview Antigravity brain transcript adapter (`~/.gemini/antigravity/brain/<id>`).
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  asObj, coalesceImportedTurns, inferProvider, normalizeWorkspacePath, num, readJsonlRecords, snippetTitle, str, truncateText, workspacePathsMatch,
  type ExternalConversationSummary, type ImportedGraphBundle, type ImportedNodeDraft, type ImportedTurnDraft, type ImportedTurnEventDraft,
} from './importer-types.ts';

const MAX_FULL_BYTES = 20 * 1024 * 1024;
const USER_REQ_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const CONV_ID_RE = /"conversationId"\s*:\s*"([^"]+)"/g;
const WS_URIS_RE = /"workspaceUris"\s*:\s*(\[[^\]]+\])/g;
const CMD_CWD_RE = /Command Working Directory:\s*([^\r\n]+)/i;
const ACTIVE_WS_RE = /Active Workspaces:\r?\n((?:\s*-\s*[^\r\n]+\r?\n?)+)/;
const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const defaultBrainDir = (override?: string): string => resolve(override ?? join(homedir(), '.gemini', 'antigravity', 'brain'));

function resolveTranscriptPath(brainDir: string, conversationId: string): string | null {
  const logsDir = join(brainDir, conversationId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  if (existsSync(fullPath)) {
    try { if (statSync(fullPath).size <= MAX_FULL_BYTES) return fullPath; } catch { /* fallback */ }
  }
  const stdPath = join(logsDir, 'transcript.jsonl');
  return existsSync(stdPath) ? stdPath : null;
}

function scanMetadata(text: string, selfId: string, workspaces: Set<string>, children: Set<string>, primaryRef: { path?: string }): void {
  for (const m of text.matchAll(CONV_ID_RE)) if (m[1] && m[1] !== selfId) children.add(m[1]);
  if (!primaryRef.path) {
    const cwdMatch = CMD_CWD_RE.exec(text);
    const cwd = cwdMatch ? normalizeWorkspacePath(cwdMatch[1]) : undefined;
    if (cwd) primaryRef.path = cwd;
  }
  for (const m of text.matchAll(WS_URIS_RE)) {
    try {
      const arr = JSON.parse(m[1]);
      if (Array.isArray(arr)) for (const u of arr) { const n = normalizeWorkspacePath(String(u)); if (n) { workspaces.add(n); if (!primaryRef.path) primaryRef.path = n; } }
    } catch { /* ignore */ }
  }
  const active = ACTIVE_WS_RE.exec(text);
  if (active) for (const line of active[1].split(/\r?\n/)) { const n = normalizeWorkspacePath(line.replace(/^\s*-\s*/, '')); if (n) workspaces.add(n); }
}

interface ParsedTranscript {
  turns: ImportedTurnDraft[]; workspaces: string[]; primaryWorkspace?: string; childIds: string[];
  modelId?: string; firstUserText?: string; createdAt: string; updatedAt: string;
}

function parseTranscriptFile(filePath: string, conversationId: string): ParsedTranscript {
  const records = readJsonlRecords(filePath);
  let fallbackIso = new Date().toISOString();
  try { fallbackIso = statSync(filePath).mtime.toISOString(); } catch { /* ignore */ }
  const turns: ImportedTurnDraft[] = [], workspaces = new Set<string>(), children = new Set<string>(), primaryRef: { path?: string } = {};
  let modelId: string | undefined, firstUserText: string | undefined, firstTs: string | undefined, lastTs: string | undefined;

  for (const rec of records) {
    const type = str(rec.type), source = str(rec.source), ts = str(rec.created_at) ?? fallbackIso;
    if (!firstTs) firstTs = ts;
    lastTs = ts;
    const raw = typeof rec.content === 'string' ? rec.content : '';
    if (type === 'USER_INPUT') {
      const m = USER_REQ_RE.exec(raw);
      const content = (m ? m[1] : raw).trim();
      if (!firstUserText && content) firstUserText = content;
      turns.push({ role: 'user', content, createdAt: ts });
      scanMetadata(raw, conversationId, workspaces, children, primaryRef);
    } else if (
      type === 'PLANNER_RESPONSE' ||
      (source === 'MODEL' && type !== 'GENERIC' && Boolean(raw || str(rec.thinking) || (Array.isArray(rec.tool_calls) && rec.tool_calls.length)))
    ) {
      const mId = str(rec.model);
      if (mId) modelId = mId;
      const events: ImportedTurnEventDraft[] = [];
      if (Array.isArray(rec.tool_calls)) {
        for (const tc of rec.tool_calls) {
          const c = asObj(tc);
          if (Object.keys(c).length) events.push({ eventType: 'tool_start', toolName: str(c.name) ?? 'tool', payload: { args: c.args ?? {} }, createdAt: ts });
        }
      }
      turns.push({
        role: 'assistant', content: raw, createdAt: ts,
        ...(str(rec.thinking) ? { reasoningText: str(rec.thinking) } : {}),
        ...(mId ? { modelId: mId, provider: inferProvider(mId, 'gemini') } : { provider: 'gemini' }),
        ...(num(rec.input_tokens) !== undefined ? { inputTokens: num(rec.input_tokens) } : {}),
        ...(num(rec.cache_read_tokens) !== undefined ? { cacheReadTokens: num(rec.cache_read_tokens) } : {}),
        ...(num(rec.output_tokens) !== undefined ? { outputTokens: num(rec.output_tokens) } : {}),
        ...(events.length ? { events } : {}),
      });
    } else if (type === 'GENERIC') {
      scanMetadata(raw, conversationId, workspaces, children, primaryRef);
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === 'assistant') {
          (turns[i].events ??= []).push({ eventType: 'tool_result', payload: { output: truncateText(raw, 16384) }, createdAt: ts });
          break;
        }
      }
    } else if (raw) scanMetadata(raw, conversationId, workspaces, children, primaryRef);
  }
  const wsList = [...workspaces];
  return { turns: coalesceImportedTurns(turns), workspaces: wsList, primaryWorkspace: primaryRef.path ?? wsList[0], childIds: [...children], modelId, firstUserText, createdAt: firstTs ?? fallbackIso, updatedAt: lastTs ?? fallbackIso };
}

/** Optional live LS metadata enrichment; fails silently to null when unavailable. */
export async function fetchAntigravityConversationMeta(conversationId: string): Promise<{ title?: string } | null> {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS, csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return null;
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrf },
      body: JSON.stringify({ conversationId }), signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const data = asObj(await res.json());
    const title = str(asObj(data.annotations).title) ?? str(asObj(data.state).summary);
    return title ? { title } : null;
  } catch { return null; }
}

export async function listAntigravityConversations(
  opts: { brainDir?: string; workspacePath?: string; limit?: number } = {},
): Promise<ExternalConversationSummary[]> {
  const brainDir = defaultBrainDir(opts.brainDir);
  if (!existsSync(brainDir)) return [];
  let entries;
  try { entries = readdirSync(brainDir, { withFileTypes: true }); } catch { return []; }
  const parsed: Array<{ id: string; filePath: string; p: ParsedTranscript }> = [];
  const childIdSet = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const filePath = resolveTranscriptPath(brainDir, entry.name);
    if (!filePath) continue;
    const p = parseTranscriptFile(filePath, entry.name);
    for (const cid of p.childIds) childIdSet.add(cid);
    parsed.push({ id: entry.name, filePath, p });
  }
  const summaries: ExternalConversationSummary[] = [];
  for (const { id, filePath, p } of parsed) {
    if (childIdSet.has(id) || !p.firstUserText) continue;
    const title = snippetTitle(p.firstUserText, id);
    if (UUID_ONLY_RE.test(title)) continue;
    const matched = opts.workspacePath ? workspacePathsMatch(p.primaryWorkspace, opts.workspacePath) : false;
    summaries.push({
      source: 'antigravity', externalId: id, title,
      workspacePath: p.primaryWorkspace, ...(opts.workspacePath ? { matchesWorkspace: matched } : {}),
      updatedAt: p.updatedAt, createdAt: p.createdAt, turnCount: p.turns.length, modelId: p.modelId, hasSubagents: p.childIds.length > 0, filePath,
    });
  }
  summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const limited = opts.limit ? summaries.slice(0, opts.limit) : summaries;
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    await Promise.all(limited.map(async (s) => { const m = await fetchAntigravityConversationMeta(s.externalId); if (m?.title) s.title = m.title; }));
  }
  return limited;
}

export async function parseAntigravityConversation(target: { conversationId?: string; filePath?: string; brainDir?: string }): Promise<ImportedGraphBundle> {
  let brainDir = defaultBrainDir(target.brainDir), conversationId = target.conversationId;
  let rootFile = target.filePath ? resolve(target.filePath) : undefined;
  if (rootFile && !conversationId) {
    const convDir = dirname(dirname(dirname(rootFile)));
    conversationId = basename(convDir) || basename(rootFile, '.jsonl');
    if (!target.brainDir) brainDir = dirname(convDir);
  }
  if (!conversationId) throw new Error('Antigravity import requires conversationId or filePath.');
  if (!rootFile) rootFile = resolveTranscriptPath(brainDir, conversationId) ?? undefined;
  if (!rootFile || !existsSync(rootFile)) throw new Error(`Antigravity transcript not found for ${conversationId}`);

  const nodes: ImportedNodeDraft[] = [], edges: ImportedGraphBundle['edges'] = [], visited = new Set<string>();
  let rootWorkspace: string | undefined;
  const visit = (convId: string, filePath: string, depth: number, parentExternalId?: string): void => {
    if (visited.has(convId)) return;
    visited.add(convId);
    const p = parseTranscriptFile(filePath, convId);
    if (!parentExternalId) rootWorkspace = p.primaryWorkspace ?? p.workspaces[0];
    nodes.push({
      externalId: convId, ...(parentExternalId ? { parentExternalId } : {}), title: snippetTitle(p.firstUserText, convId),
      role: parentExternalId ? 'coder' : 'planner', modelId: p.modelId, provider: inferProvider(p.modelId, 'gemini'), createdAt: p.createdAt, turns: p.turns,
    });
    if (depth >= 2) return;
    for (const childId of p.childIds) {
      if (visited.has(childId)) continue;
      const childFile = resolveTranscriptPath(brainDir, childId);
      if (!childFile) continue;
      edges.push({ fromExternalId: convId, toExternalId: childId, edgeType: 'HOT_SWAP_HANDOFF' });
      visit(childId, childFile, depth + 1, convId);
    }
  };
  visit(conversationId, rootFile, 0);
  const title = (await fetchAntigravityConversationMeta(conversationId))?.title ?? nodes[0]?.title ?? conversationId;
  if (nodes[0]) nodes[0].title = title;
  return { source: 'antigravity', rootExternalId: conversationId, title, workspacePath: rootWorkspace, nodes, edges };
}
