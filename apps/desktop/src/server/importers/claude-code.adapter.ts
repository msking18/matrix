/**
 * @fileoverview Claude Code CLI JSONL adapter (`~/.claude/projects/<encoded-project>/*.jsonl`).
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  asObj, coalesceImportedTurns, inferProvider, normalizeWorkspacePath, num, readJsonlRecords, snippetTitle, str, truncateText, workspacePathsMatch,
  type ExternalConversationSummary, type ImportedGraphBundle, type ImportedNodeDraft, type ImportedTurnDraft, type ImportedTurnEventDraft,
} from './importer-types.ts';

const defaultClaudeDir = (override?: string): string => resolve(override ?? join(homedir(), '.claude', 'projects'));
const extractText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((b) => str(asObj(b).text) ?? '').filter(Boolean).join('\n') : '';

function isPureToolResult(rec: Record<string, unknown>): boolean {
  if (str(rec.type) !== 'user') return false;
  const content = asObj(rec.message).content;
  if (!Array.isArray(content) || !content.length) return false;
  let hasResult = false;
  for (const b of content) {
    const blk = asObj(b);
    if (blk.type === 'tool_result') hasResult = true;
    else if (blk.type === 'text' && str(blk.text)?.trim()) return false;
  }
  return hasResult;
}

function collectClaudeFiles(claudeDir: string): string[] {
  if (!existsSync(claudeDir)) return [];
  const files: string[] = [];
  const scan = (dir: string): void => {
    try { for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isFile() && e.name.endsWith('.jsonl')) files.push(join(dir, e.name)); } catch { /* skip */ }
  };
  try {
    for (const p of readdirSync(claudeDir, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      const dir = join(claudeDir, p.name);
      scan(dir);
      if (existsSync(join(dir, 'sessions'))) scan(join(dir, 'sessions'));
    }
  } catch { /* skip */ }
  return files;
}

interface ClaudeEntry {
  uuid: string; parentUuid?: string; type: 'user' | 'assistant' | 'system';
  ts: string; rec: Record<string, unknown>; toolResultOnly: boolean;
}

function applyEntry(entry: ClaudeEntry, node: ImportedNodeDraft, toolNames: Map<string, string>): void {
  const msg = asObj(entry.rec.message), content = msg.content;
  if (entry.type === 'system') {
    const text = extractText(content ?? entry.rec.content).trim();
    if (text) node.turns.push({ role: 'system', content: text, createdAt: entry.ts });
    return;
  }
  if (entry.type === 'user') {
    const texts: string[] = [];
    if (Array.isArray(content)) {
      for (const raw of content) {
        const blk = asObj(raw);
        if (blk.type === 'tool_result') {
          const id = str(blk.tool_use_id);
          const out = typeof blk.content === 'string' ? blk.content : extractText(blk.content) || JSON.stringify(blk.content ?? '');
          const ev: ImportedTurnEventDraft = {
            eventType: 'tool_result', ...(id && toolNames.get(id) ? { toolName: toolNames.get(id) } : {}),
            payload: { ...(id ? { toolUseId: id } : {}), ...(blk.is_error ? { isError: true } : {}), output: truncateText(out, 16384) }, createdAt: entry.ts,
          };
          for (let i = node.turns.length - 1; i >= 0; i--) if (node.turns[i].role === 'assistant') { (node.turns[i].events ??= []).push(ev); break; }
        } else if (blk.type === 'text' && str(blk.text)) texts.push(String(blk.text));
      }
    } else if (typeof content === 'string') texts.push(content);
    const text = texts.join('\n').trim();
    if (text) node.turns.push({ role: 'user', content: text, createdAt: entry.ts });
    return;
  }
  const texts: string[] = [], thoughts: string[] = [], events: ImportedTurnEventDraft[] = [];
  if (typeof content === 'string') texts.push(content);
  else if (Array.isArray(content)) {
    for (const raw of content) {
      const blk = asObj(raw);
      if (blk.type === 'text' && str(blk.text)) texts.push(String(blk.text));
      else if (blk.type === 'thinking' && str(blk.thinking)) thoughts.push(String(blk.thinking));
      else if (blk.type === 'tool_use') {
        const name = str(blk.name) ?? 'tool', id = str(blk.id);
        if (id) toolNames.set(id, name);
        events.push({ eventType: 'tool_start', toolName: name, payload: { ...(id ? { toolUseId: id } : {}), input: blk.input ?? {} }, createdAt: entry.ts });
      }
    }
  }
  const modelId = str(msg.model) ?? str(entry.rec.model), usage = asObj(msg.usage ?? entry.rec.usage);
  if (modelId && !node.modelId) { node.modelId = modelId; node.provider = inferProvider(modelId, 'anthropic'); }
  const turn: ImportedTurnDraft = {
    role: 'assistant', content: texts.join('\n'), createdAt: entry.ts,
    ...(thoughts.length ? { reasoningText: thoughts.join('\n') } : {}),
    ...(modelId ? { modelId, provider: inferProvider(modelId, 'anthropic') } : { provider: 'anthropic' }),
    ...(num(usage.input_tokens) !== undefined ? { inputTokens: num(usage.input_tokens) } : {}),
    ...(num(usage.output_tokens) !== undefined ? { outputTokens: num(usage.output_tokens) } : {}),
    ...(num(usage.cache_read_input_tokens) !== undefined ? { cacheReadTokens: num(usage.cache_read_input_tokens) } : {}),
    ...(events.length ? { events } : {}),
  };
  if (turn.content || turn.reasoningText || turn.events?.length) node.turns.push(turn);
}

export function parseClaudeCodeConversation(filePath: string): ImportedGraphBundle {
  const absPath = resolve(filePath), records = readJsonlRecords(absPath);
  let fallbackIso = new Date().toISOString();
  try { fallbackIso = statSync(absPath).mtime.toISOString(); } catch { /* ignore */ }
  let sessionId = basename(absPath, '.jsonl'), workspacePath: string | undefined, summaryTitle: string | undefined;
  const entries: ClaudeEntry[] = [], byId = new Map<string, ClaudeEntry>();
  for (let i = 0; i < records.length; i++) {
    const rec = records[i], type = str(rec.type);
    if (str(rec.sessionId)) sessionId = str(rec.sessionId)!;
    if (!workspacePath && str(rec.cwd)) workspacePath = normalizeWorkspacePath(str(rec.cwd));
    if (type === 'summary' && str(rec.summary) && !summaryTitle) summaryTitle = str(rec.summary);
    if (type !== 'user' && type !== 'assistant' && type !== 'system') continue;
    const uuid = str(rec.uuid) ?? `row-${i}`, ts = str(rec.timestamp) ?? fallbackIso;
    const entry: ClaudeEntry = { uuid, parentUuid: str(rec.parentUuid), type, ts, rec, toolResultOnly: isPureToolResult(rec) };
    entries.push(entry);
    byId.set(uuid, entry);
  }
  const childrenMap = new Map<string, ClaudeEntry[]>(), roots: ClaudeEntry[] = [];
  for (const e of entries) {
    if (e.parentUuid && byId.has(e.parentUuid)) { const l = childrenMap.get(e.parentUuid) ?? []; l.push(e); childrenMap.set(e.parentUuid, l); }
    else roots.push(e);
  }
  const rootNode: ImportedNodeDraft = { externalId: sessionId, title: sessionId, role: 'planner', provider: 'anthropic', createdAt: entries[0]?.ts ?? fallbackIso, turns: [] };
  const nodes: ImportedNodeDraft[] = [rootNode], edges: ImportedGraphBundle['edges'] = [], visited = new Set<string>(), toolNames = new Map<string, string>();
  let branchSeq = 1;

  const walk = (entry: ClaudeEntry, cur: ImportedNodeDraft): void => {
    if (visited.has(entry.uuid)) return;
    visited.add(entry.uuid);
    applyEntry(entry, cur, toolNames);
    const kids = childrenMap.get(entry.uuid) ?? [];
    for (const k of kids.filter((c) => c.toolResultOnly)) walk(k, cur);
    const msgKids = kids.filter((c) => !c.toolResultOnly);
    if (msgKids.length >= 1) walk(msgKids[0], cur);
    for (let i = 1; i < msgKids.length; i++) {
      const alt = msgKids[i], branchId = `${sessionId}:branch-${branchSeq++}`;
      const branch: ImportedNodeDraft = { externalId: branchId, parentExternalId: cur.externalId, title: `Branch ${branchSeq - 1}`, role: 'coder', provider: 'anthropic', createdAt: alt.ts, turns: [] };
      nodes.push(branch);
      edges.push({ fromExternalId: cur.externalId, toExternalId: branchId, edgeType: 'ARENA_FORK' });
      walk(alt, branch);
      branch.title = snippetTitle(branch.turns.find((t) => t.role === 'user')?.content, branch.title);
    }
  };
  for (const r of roots) walk(r, rootNode);
  for (const n of nodes) n.turns = coalesceImportedTurns(n.turns);
  rootNode.title = snippetTitle(summaryTitle ?? rootNode.turns.find((t) => t.role === 'user')?.content, sessionId);
  return { source: 'claude-code', rootExternalId: sessionId, title: rootNode.title, workspacePath, nodes, edges };
}

export function listClaudeCodeConversations(opts: { claudeDir?: string; workspacePath?: string; limit?: number } = {}): ExternalConversationSummary[] {
  const out: ExternalConversationSummary[] = [];
  for (const filePath of collectClaudeFiles(defaultClaudeDir(opts.claudeDir))) {
    const b = parseClaudeCodeConversation(filePath);
    let mtime = new Date().toISOString();
    try { mtime = statSync(filePath).mtime.toISOString(); } catch { /* ignore */ }
    const allTurns = b.nodes.flatMap((n) => n.turns);
    out.push({
      source: 'claude-code', externalId: b.rootExternalId, title: b.title, workspacePath: b.workspacePath,
      ...(opts.workspacePath ? { matchesWorkspace: workspacePathsMatch(b.workspacePath, opts.workspacePath) } : {}),
      updatedAt: allTurns[allTurns.length - 1]?.createdAt ?? mtime, createdAt: b.nodes[0]?.createdAt ?? mtime,
      turnCount: allTurns.length, modelId: b.nodes[0]?.modelId, hasSubagents: b.nodes.length > 1, filePath,
    });
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return opts.limit ? out.slice(0, opts.limit) : out;
}
