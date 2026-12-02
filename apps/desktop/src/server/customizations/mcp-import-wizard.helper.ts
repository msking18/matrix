/**
 * @fileoverview Explicit multi-host MCP Import Wizard: scans external AI tool configs,
 * parses raw `mcpServers`/`servers` JSON, flags inline secrets, and imports selected servers.
 */
import { isRecord } from './mcp-client-stdio.helper.ts';
import {
  discoverImportHostConfigs, inferMcpTransport,
  type DiscoveredImportHostEntry, type HostImportDiscoveryOptions, type ImportHostSourceId,
} from './mcp-host-discovery.helper.ts';
import {
  assertScope, cleanStrArr, cleanStrMap, probedToManualTools, SERVER_ID_RE,
  type McpManualToolItem, type McpRegistryScope, type McpServerCatalogItem,
} from './mcp-registry.helper.ts';
import type { McpRegistryService } from './mcp-registry-service.ts';

export type McpImportSourceKind = ImportHostSourceId | 'raw-json';

export interface McpImportCandidate {
  source: McpImportSourceKind;
  configPath?: string;
  serverId: string;
  transport: 'stdio' | 'sse' | 'streamable-http';
  mode: 'eager' | 'lazy';
  enabled: boolean;
  command?: string;
  args: string[];
  env?: Record<string, string>;
  envKeys: string[];
  url?: string;
  headers?: Record<string, string>;
  headerKeys: string[];
  manualTools?: McpManualToolItem[];
  hasInlineSecrets: boolean;
  inlineSecretKeys: string[];
  alreadyConfigured: boolean;
  selected?: boolean;
}

export type SanitizedMcpImportCandidate = Omit<McpImportCandidate, 'env' | 'headers'>;

export interface McpImportResult {
  scope: McpRegistryScope;
  importedIds: string[];
  skippedIds: string[];
  servers: McpServerCatalogItem[];
}

/** Strips plaintext `env` and `headers` secret maps before sending candidates over IPC. */
export function sanitizeImportCandidate(c: McpImportCandidate): SanitizedMcpImportCandidate {
  const { env: _env, headers: _headers, ...rest } = c;
  return rest;
}

const VAULT_OR_ENV_REF_RE = /^\$\{[^}]+\}$/;
const SECRET_ENV_KEY_RE = /(?:token|secret|key|pass(?:word|wd)?|auth|credential|bearer|pat)/i;
const SECRET_HDR_KEY_RE = /(?:authorization|x-api-key|api-key|token|secret|cookie)/i;
const SECRET_VAL_RE = /^(?:ghp_|gho_|ghu_|ghs_|github_pat_|sk-[a-zA-Z0-9]|xox[baprs]-|AIza[0-9A-Za-z_-]|AKIA[0-9A-Z]{16}|Bearer\s+\S+|Basic\s+\S+)/i;

/** Returns env/header keys that contain non-placeholder inline secret literals. */
export function detectInlineSecretKeys(
  env?: Record<string, string>,
  headers?: Record<string, string>,
): string[] {
  const flagged: string[] = [];
  for (const [k, v] of Object.entries(env ?? {})) {
    const val = v.trim();
    if (!val || VAULT_OR_ENV_REF_RE.test(val)) continue;
    if (SECRET_ENV_KEY_RE.test(k) || SECRET_VAL_RE.test(val)) flagged.push(k);
  }
  for (const [k, v] of Object.entries(headers ?? {})) {
    const val = v.trim();
    if (!val || VAULT_OR_ENV_REF_RE.test(val)) continue;
    if (SECRET_HDR_KEY_RE.test(k) || SECRET_VAL_RE.test(val)) flagged.push(k);
  }
  return Array.from(new Set(flagged));
}

function toCandidate(
  entry: Omit<DiscoveredImportHostEntry, 'source'> & { source: McpImportSourceKind; configPath?: string },
  existingIds: ReadonlySet<string>,
): McpImportCandidate {
  const inlineSecretKeys = detectInlineSecretKeys(entry.env, entry.headers);
  const alreadyConfigured = existingIds.has(entry.serverId);
  const manualTools = entry.tools.length > 0 ? probedToManualTools(entry.tools) : undefined;
  return {
    source: entry.source,
    ...(entry.configPath ? { configPath: entry.configPath } : {}),
    serverId: entry.serverId,
    transport: entry.transport,
    mode: 'lazy',
    enabled: entry.disabled !== true,
    ...(entry.command ? { command: entry.command } : {}),
    args: [...entry.args],
    ...(entry.env ? { env: { ...entry.env } } : {}),
    envKeys: [...entry.envKeys],
    ...(entry.url ? { url: entry.url } : {}),
    ...(entry.headers ? { headers: { ...entry.headers } } : {}),
    headerKeys: [...entry.headerKeys],
    ...(manualTools ? { manualTools } : {}),
    hasInlineSecrets: inlineSecretKeys.length > 0,
    inlineSecretKeys,
    alreadyConfigured,
    selected: !alreadyConfigured,
  };
}

/** Scans supported AI host configs (`antigravity`, `claude-desktop`, `cursor`, `vscode`, `codex`). */
export function scanImportSources(
  opts?: HostImportDiscoveryOptions,
  registry?: Pick<McpRegistryService, 'listCatalog'>,
): McpImportCandidate[] {
  const existing = new Set((registry?.listCatalog() ?? []).map((s) => s.serverId));
  return discoverImportHostConfigs(opts)
    .filter((e) => SERVER_ID_RE.test(e.serverId))
    .map((e) => toCandidate(e, existing))
    .sort((a, b) => a.serverId.localeCompare(b.serverId) || a.source.localeCompare(b.source));
}

/** Parses pasted raw JSON (`{ mcpServers }` or VS Code `{ servers }`) into normalized candidates. */
export function parseRawMcpJson(
  raw: string | Record<string, unknown>,
  opts?: { existingIds?: ReadonlySet<string> | readonly string[] },
): McpImportCandidate[] {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) throw new Error('Paste a non-empty MCP JSON payload.');
    try { parsed = JSON.parse(raw); } catch (e) { throw new Error(`Invalid MCP JSON: ${e instanceof Error ? e.message : String(e)}`); }
  }
  if (!isRecord(parsed)) throw new Error('MCP JSON must be an object containing "mcpServers" or "servers".');
  const map = isRecord(parsed.mcpServers) ? parsed.mcpServers : isRecord(parsed.servers) ? parsed.servers : null;
  if (!map) throw new Error('MCP JSON must include a "mcpServers" or "servers" object.');
  const existing = opts?.existingIds instanceof Set
    ? opts.existingIds
    : new Set(Array.isArray(opts?.existingIds) ? opts.existingIds : []);
  const out: McpImportCandidate[] = [];
  for (const [rawId, cfg] of Object.entries(map)) {
    const serverId = rawId.trim();
    if (!SERVER_ID_RE.test(serverId) || !isRecord(cfg)) continue;
    const url = typeof cfg.url === 'string' && cfg.url.trim() ? cfg.url.trim()
      : (typeof cfg.serverUrl === 'string' && cfg.serverUrl.trim() ? cfg.serverUrl.trim() : undefined);
    const command = typeof cfg.command === 'string' && cfg.command.trim() ? cfg.command.trim() : undefined;
    const env = cleanStrMap(cfg.env);
    const headers = cleanStrMap(cfg.headers) ?? cleanStrMap(cfg.http_headers);
    const args = cleanStrArr(Array.isArray(cfg.args) ? (cfg.args as string[]) : undefined);
    out.push(toCandidate({
      source: 'raw-json',
      serverId,
      transport: inferMcpTransport(cfg, url),
      ...(command ? { command } : {}),
      args,
      ...(env ? { env } : {}),
      envKeys: Object.keys(env ?? {}),
      ...(url ? { url } : {}),
      ...(headers ? { headers } : {}),
      headerKeys: Object.keys(headers ?? {}),
      disabled: cfg.disabled === true || cfg.enabled === false,
      tools: [],
    }, existing));
  }
  return out;
}

/** Writes only selected import candidates into Matrix's global or workspace `mcp.json`. */
export function importSelectedMcpServers(
  registry: Pick<McpRegistryService, 'upsertServer'>,
  candidates: readonly McpImportCandidate[],
  opts: { scope: McpRegistryScope; selectedIds?: readonly string[] },
): McpImportResult {
  const scope = assertScope(opts.scope);
  const selectedSet = opts.selectedIds ? new Set(opts.selectedIds) : null;
  const importedSet = new Set<string>(), skippedIds: string[] = [], servers: McpServerCatalogItem[] = [];
  for (const c of candidates) {
    const isChosen = selectedSet ? selectedSet.has(c.serverId) : c.selected !== false;
    if (!isChosen) { skippedIds.push(c.serverId); continue; }
    const saved = registry.upsertServer({
      scope, serverId: c.serverId, transport: c.transport, mode: c.mode ?? 'lazy', enabled: c.enabled ?? true,
      ...(c.command ? { command: c.command } : {}), ...(c.args?.length ? { args: c.args } : {}),
      ...(c.env ? { env: c.env } : {}), ...(c.envKeys?.length ? { envKeys: c.envKeys } : {}),
      ...(c.url ? { url: c.url } : {}), ...(c.headers ? { headers: c.headers } : {}),
      ...(c.manualTools?.length ? {
        manualTools: c.manualTools.map((t) => ({
          name: t.name, description: t.description, parametersSchema: t.parametersSchema,
          ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}), ...(t.annotations ? { annotations: t.annotations } : {}),
        })),
      } : {}),
    });
    importedSet.add(saved.serverId);
    servers.push(saved);
  }
  return { scope, importedIds: [...importedSet], skippedIds, servers };
}
