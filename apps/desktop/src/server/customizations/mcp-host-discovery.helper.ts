/**
 * @fileoverview Explicit multi-host MCP configuration discovery for the Import Wizard
 * (`antigravity`, `claude-desktop`, `cursor`, `vscode`, and `codex` JSON/TOML). Zero passive merges.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isRecord, normalizeProbedTools, type ProbedMcpTool } from './mcp-client-stdio.helper.ts';

export type ImportHostSourceId = 'antigravity' | 'claude-desktop' | 'cursor' | 'vscode' | 'codex';

export interface DiscoveredImportHostEntry {
  source: ImportHostSourceId; serverId: string; configPath: string;
  transport: 'stdio' | 'sse' | 'streamable-http'; command?: string; args: string[];
  env?: Record<string, string>; envKeys: string[]; url?: string;
  headers?: Record<string, string>; headerKeys: string[]; disabled?: boolean; tools: ProbedMcpTool[];
}
export interface HostImportDiscoveryOptions { homeDir?: string; workspaceDir?: string; platform?: NodeJS.Platform; appDataDir?: string; }

const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const cleanMap = (v: unknown): Record<string, string> | undefined => {
  if (!isRecord(v)) return undefined;
  const out = Object.fromEntries(Object.entries(v).filter(([, val]) => typeof val === 'string')) as Record<string, string>;
  return Object.keys(out).length > 0 ? out : undefined;
};
const cleanArr = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [];
const readJsonSafe = (p: string): unknown => { if (!existsSync(p)) return null; try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };

/** Infers MCP transport protocol from explicit config fields or endpoint URL. */
export function inferMcpTransport(raw: Record<string, unknown>, url?: string): 'stdio' | 'sse' | 'streamable-http' {
  const decl = (optStr(raw.transport) ?? optStr(raw.type) ?? '').toLowerCase();
  if (decl === 'sse') return 'sse';
  if (decl === 'streamable-http' || decl === 'http' || decl === 'streamablehttp') return 'streamable-http';
  if (decl === 'stdio') return 'stdio';
  if (url) return /\/sse(\?|$)/i.test(url) ? 'sse' : 'streamable-http';
  return 'stdio';
}

const stripTomlComment = (line: string): string => {
  let q: '"' | "'" | null = null, esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (esc) { esc = false; continue; }
    if (ch === '\\' && q === '"') { esc = true; continue; }
    if ((ch === '"' || ch === "'") && (!q || q === ch)) { q = q ? null : ch; continue; }
    if (ch === '#' && !q) return line.slice(0, i);
  }
  return line;
};
const unquote = (s: string): string => { const t = s.trim(); return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t; };
const splitTopLevel = (body: string): string[] => {
  const parts: string[] = []; let cur = '', q: '"' | "'" | null = null, esc = false;
  for (const ch of body) {
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && q === '"') { cur += ch; esc = true; continue; }
    if ((ch === '"' || ch === "'") && (!q || q === ch)) { q = q ? null : ch; cur += ch; continue; }
    if (ch === ',' && !q) { if (cur.trim()) parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
};
const parseTomlVal = (raw: string): unknown => {
  const t = raw.trim();
  if (t === 'true' || t === 'false') return t === 'true';
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  if (t.startsWith('[') && t.endsWith(']')) return splitTopLevel(t.slice(1, -1)).map(unquote);
  if (t.startsWith('{') && t.endsWith('}')) {
    const out: Record<string, string> = {};
    for (const item of splitTopLevel(t.slice(1, -1))) { const eq = item.indexOf('='); if (eq > 0) out[unquote(item.slice(0, eq))] = unquote(item.slice(eq + 1)); }
    return out;
  }
  return t;
};

/** Parses `[mcp_servers.<id>]` sections from a Codex `config.toml` file. */
export function parseCodexTomlMcpServers(tomlText: string): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {}, lines = tomlText.split(/\r?\n/);
  let curId = '', curSub: 'env' | 'headers' | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]!).trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const sec = line.slice(1, -1).trim(), sub = /\.(env|headers|http_headers)$/.exec(sec);
      curSub = sub ? (sub[1] === 'env' ? 'env' : 'headers') : null;
      const m = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))$/.exec(sub ? sec.slice(0, sub.index) : sec);
      curId = m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
      if (curId) servers[curId] ??= {};
      continue;
    }
    const eq = curId ? line.indexOf('=') : -1;
    if (eq <= 0) continue;
    const key = unquote(line.slice(0, eq));
    let valStr = line.slice(eq + 1).trim();
    while (valStr.startsWith('[') && !valStr.endsWith(']') && i + 1 < lines.length) valStr += ` ${stripTomlComment(lines[++i]!).trim()}`;
    const val = parseTomlVal(valStr), target = servers[curId]!;
    if (curSub) { if (typeof val === 'string') ((isRecord(target[curSub]) ? target[curSub] : (target[curSub] = {})) as Record<string, unknown>)[key] = val; }
    else target[key === 'http_headers' ? 'headers' : key] = val;
  }
  return servers;
}

function pushMapEntries(source: ImportHostSourceId, configPath: string, map: unknown, out: DiscoveredImportHostEntry[], pluginName?: string): void {
  if (!isRecord(map)) return;
  for (const [rawId, cfg] of Object.entries(map)) {
    const baseId = rawId.trim();
    if (!baseId || !isRecord(cfg)) continue;
    const serverId = pluginName && baseId.toLowerCase() === 'mcp' ? `${pluginName}_${baseId}` : baseId;
    const url = optStr(cfg.url) ?? optStr(cfg.serverUrl), command = optStr(cfg.command);
    const env = cleanMap(cfg.env), headers = cleanMap(cfg.headers) ?? cleanMap(cfg.http_headers);
    out.push({
      source, serverId, configPath, transport: inferMcpTransport(cfg, url), ...(command ? { command } : {}),
      args: cleanArr(cfg.args), ...(env ? { env } : {}), envKeys: Object.keys(env ?? {}),
      ...(url ? { url } : {}), ...(headers ? { headers } : {}), headerKeys: Object.keys(headers ?? {}),
      ...(cfg.disabled === true || cfg.enabled === false ? { disabled: true } : {}), tools: [],
    });
  }
}

function loadJsonServers(source: ImportHostSourceId, filePath: string, out: DiscoveredImportHostEntry[], pluginName?: string): void {
  const parsed = readJsonSafe(filePath);
  if (isRecord(parsed)) pushMapEntries(source, filePath, isRecord(parsed.mcpServers) ? parsed.mcpServers : parsed.servers, out, pluginName);
}

function attachAntigravityCache(geminiDir: string, entries: DiscoveredImportHostEntry[]): void {
  const cacheRoot = join(geminiDir, 'antigravity', 'mcp');
  if (!existsSync(cacheRoot)) return;
  let dirs; try { dirs = readdirSync(cacheRoot, { withFileTypes: true }); } catch { return; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const files = (() => { try { return readdirSync(join(cacheRoot, d.name)); } catch { return []; } })();
    const rawTools: unknown[] = [];
    for (const f of files) {
      if (f.toLowerCase() === 'instructions.md' || !f.toLowerCase().endsWith('.json')) continue;
      const p = readJsonSafe(join(cacheRoot, d.name, f));
      if (Array.isArray(p)) rawTools.push(...p); else if (isRecord(p) && Array.isArray(p.tools)) rawTools.push(...p.tools); else if (isRecord(p)) rawTools.push(p);
    }
    const tools = normalizeProbedTools(rawTools).sort((a, b) => a.name.localeCompare(b.name));
    if (!tools.length) continue;
    const lower = d.name.toLowerCase();
    const match = entries.find((e) => e.source === 'antigravity' && (e.serverId.toLowerCase() === lower || lower.endsWith(`_${e.serverId.toLowerCase()}`)));
    if (match && !match.tools.length) match.tools = tools;
  }
}

/** Explicitly discovers MCP server definitions from external AI tools for the Import Wizard. */
export function discoverImportHostConfigs(opts?: HostImportDiscoveryOptions): DiscoveredImportHostEntry[] {
  const home = opts?.homeDir?.trim() || homedir(), ws = opts?.workspaceDir?.trim() ? resolve(opts.workspaceDir) : '';
  const platform = opts?.platform ?? process.platform, out: DiscoveredImportHostEntry[] = [], geminiDir = join(home, '.gemini');
  loadJsonServers('antigravity', join(geminiDir, 'config', 'mcp_config.json'), out);
  loadJsonServers('antigravity', join(geminiDir, 'antigravity', 'mcp_config.json'), out);
  for (const pRoot of [join(geminiDir, 'config', 'plugins'), join(geminiDir, 'antigravity', 'plugins')]) {
    if (!existsSync(pRoot)) continue;
    try {
      for (const d of readdirSync(pRoot, { withFileTypes: true })) if (d.isDirectory()) loadJsonServers('antigravity', join(pRoot, d.name, 'mcp_config.json'), out, d.name);
    } catch { /* ignore unreadable plugin root */ }
  }
  attachAntigravityCache(geminiDir, out);

  const appData = opts?.appDataDir ?? (opts?.homeDir ? join(home, 'AppData', 'Roaming') : (process.env.APPDATA || join(home, 'AppData', 'Roaming')));
  const claudeDesktop = platform === 'win32' ? join(appData, 'Claude', 'claude_desktop_config.json')
    : platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : join(home, '.config', 'Claude', 'claude_desktop_config.json');
  loadJsonServers('claude-desktop', claudeDesktop, out);
  const claudeJson = readJsonSafe(join(home, '.claude.json'));
  if (isRecord(claudeJson)) {
    pushMapEntries('claude-desktop', join(home, '.claude.json'), claudeJson.mcpServers, out);
    if (ws && isRecord(claudeJson.projects) && isRecord(claudeJson.projects[ws])) pushMapEntries('claude-desktop', join(home, '.claude.json'), claudeJson.projects[ws].mcpServers, out);
  }
  loadJsonServers('cursor', join(home, '.cursor', 'mcp.json'), out);
  if (ws) { loadJsonServers('cursor', join(ws, '.cursor', 'mcp.json'), out); loadJsonServers('vscode', join(ws, '.vscode', 'mcp.json'), out); }
  loadJsonServers('codex', join(home, '.codex', 'config.json'), out);
  const codexToml = join(home, '.codex', 'config.toml');
  if (existsSync(codexToml)) { try { pushMapEntries('codex', codexToml, parseCodexTomlMcpServers(readFileSync(codexToml, 'utf8')), out); } catch { /* ignore */ } }
  return out;
}
