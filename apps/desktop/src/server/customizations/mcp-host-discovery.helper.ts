/**
 * @fileoverview Passive, zero-spawn host MCP configuration and cached tool schema
 * discovery from `~/.gemini/config/mcp_config.json` and `~/.gemini/antigravity/mcp/`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isRecord, normalizeProbedTools, type ProbedMcpTool } from './mcp-client-stdio.helper.ts';

export interface DiscoveredHostMcpEntry {
  serverId: string;
  source: 'host-config' | 'host-cache' | 'host-config+cache';
  configPath?: string;
  cacheDir?: string;
  transport: 'stdio' | 'sse' | 'streamable-http';
  command?: string;
  args: string[];
  env?: Record<string, string>;
  envKeys: string[];
  url?: string;
  headers?: Record<string, string>;
  headerKeys: string[];
  disabled?: boolean;
  tools: ProbedMcpTool[];
}

export interface HostMcpDiscoveryOptions { homeDir?: string; geminiDir?: string; }

const optStr = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const cleanStrRecord = (v: unknown): Record<string, string> | undefined => {
  if (!isRecord(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string') out[k] = val;
  return Object.keys(out).length > 0 ? out : undefined;
};
const cleanStrArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [];

function inferTransport(raw: Record<string, unknown>, url?: string): 'stdio' | 'sse' | 'streamable-http' {
  const declared = (optStr(raw.transport) ?? optStr(raw.type) ?? '').toLowerCase();
  if (declared === 'sse') return 'sse';
  if (declared === 'streamable-http' || declared === 'http' || declared === 'streamablehttp') return 'streamable-http';
  if (declared === 'stdio') return 'stdio';
  if (url) return /\/sse(\?|$)/i.test(url) ? 'sse' : 'streamable-http';
  return 'stdio';
}

function readJsonSafe(filePath: string): unknown {
  if (!existsSync(filePath)) return null;
  try { return JSON.parse(readFileSync(filePath, 'utf8')); } catch { return null; }
}

function loadHostConfigFile(filePath: string, byId: Map<string, DiscoveredHostMcpEntry>, pluginName?: string): void {
  const parsed = readJsonSafe(filePath);
  if (!isRecord(parsed)) return;
  const map = isRecord(parsed.mcpServers) ? parsed.mcpServers : isRecord(parsed.servers) ? parsed.servers : null;
  if (!map) return;
  for (const [rawId, cfg] of Object.entries(map)) {
    const baseId = rawId.trim();
    if (!baseId || !isRecord(cfg)) continue;
    const serverId = pluginName && baseId.toLowerCase() === 'mcp' ? `${pluginName}_${baseId}` : baseId;
    const url = optStr(cfg.url) ?? optStr(cfg.serverUrl);
    const command = optStr(cfg.command);
    const args = cleanStrArray(cfg.args);
    const env = cleanStrRecord(cfg.env);
    const headers = cleanStrRecord(cfg.headers);
    const prev = byId.get(serverId);
    byId.set(serverId, {
      serverId,
      source: prev?.cacheDir ? 'host-config+cache' : 'host-config',
      configPath: filePath,
      ...(prev?.cacheDir ? { cacheDir: prev.cacheDir } : {}),
      transport: inferTransport(cfg, url),
      ...(command ? { command } : {}),
      args,
      ...(env ? { env } : {}),
      envKeys: Object.keys(env ?? {}),
      ...(url ? { url } : {}),
      ...(headers ? { headers } : {}),
      headerKeys: Object.keys(headers ?? {}),
      ...(cfg.disabled === true ? { disabled: true } : {}),
      tools: prev?.tools ?? [],
    });
  }
}

function loadPluginConfigs(pluginsDir: string, byId: Map<string, DiscoveredHostMcpEntry>): void {
  if (!existsSync(pluginsDir)) return;
  let dirs;
  try { dirs = readdirSync(pluginsDir, { withFileTypes: true }); } catch { return; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    loadHostConfigFile(join(pluginsDir, d.name, 'mcp_config.json'), byId, d.name);
  }
}

function loadCachedToolSchemas(serverDir: string): ProbedMcpTool[] {
  let names: string[];
  try { names = readdirSync(serverDir); } catch { return []; }
  const rawTools: unknown[] = [];
  for (const fileName of names) {
    if (fileName.toLowerCase() === 'instructions.md' || !fileName.toLowerCase().endsWith('.json')) continue;
    const parsed = readJsonSafe(join(serverDir, fileName));
    if (!parsed) continue;
    if (Array.isArray(parsed)) rawTools.push(...parsed);
    else if (isRecord(parsed) && Array.isArray(parsed.tools)) rawTools.push(...parsed.tools);
    else if (isRecord(parsed)) rawTools.push(parsed);
  }
  return normalizeProbedTools(rawTools).sort((a, b) => a.name.localeCompare(b.name));
}

function findMatchingServerId(byId: Map<string, DiscoveredHostMcpEntry>, dirName: string): string | null {
  if (byId.has(dirName)) return dirName;
  const lower = dirName.toLowerCase();
  for (const id of byId.keys()) if (id.toLowerCase() === lower) return id;
  for (const id of byId.keys()) if (lower.endsWith(`_${id.toLowerCase()}`)) return id;
  return null;
}

/** Passively discovers host MCP server configs and cached Antigravity tool schemas without spawning processes. */
export function discoverHostMcpServers(opts?: HostMcpDiscoveryOptions): DiscoveredHostMcpEntry[] {
  const home = opts?.homeDir?.trim() || homedir();
  const geminiDir = opts?.geminiDir?.trim() ? resolve(opts.geminiDir) : join(home, '.gemini');
  const byId = new Map<string, DiscoveredHostMcpEntry>();

  loadHostConfigFile(join(geminiDir, 'config', 'mcp_config.json'), byId);
  loadHostConfigFile(join(geminiDir, 'antigravity', 'mcp_config.json'), byId);
  loadPluginConfigs(join(geminiDir, 'config', 'plugins'), byId);
  loadPluginConfigs(join(geminiDir, 'antigravity', 'plugins'), byId);

  const cacheRoot = join(geminiDir, 'antigravity', 'mcp');
  if (existsSync(cacheRoot)) {
    let entries;
    try { entries = readdirSync(cacheRoot, { withFileTypes: true }); } catch { entries = []; }
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const cacheDir = join(cacheRoot, dirent.name);
      const tools = loadCachedToolSchemas(cacheDir);
      const matchedId = findMatchingServerId(byId, dirent.name);
      if (matchedId) {
        const existing = byId.get(matchedId)!;
        byId.set(matchedId, { ...existing, source: 'host-config+cache', cacheDir, tools: tools.length > 0 ? tools : existing.tools });
      } else if (tools.length > 0) {
        byId.set(dirent.name, {
          serverId: dirent.name, source: 'host-cache', cacheDir,
          transport: 'stdio', args: [], envKeys: [], headerKeys: [], tools,
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.serverId.localeCompare(b.serverId));
}
