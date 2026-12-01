/**
 * @fileoverview Headless CLI command handlers for `matrix mcp` (`list`, `inspect`,
 * `enable`, `disable`, `call`) and `matrix import` (`list`, `run`).
 */

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ImportedGraphMode } from '../../../../packages/shared-types/src/index.ts';
import { DagRepository, MatrixDatabase, TurnsRepository, applyMigrations } from '../../../../packages/storage/src/index.ts';
import {
  GlobalRegistryService, McpRegistryService, ProjectGraphService, importExternalConversation, listExternalConversations,
} from '../../../../packages/agent-runtime/src/index.ts';
import type { ExternalSourceId } from '../../../desktop/src/server/importers/importer-types.ts';
import { resolveWorkspaceProjectId } from '../../../desktop/src/server/workspace/workspace-seed.ts';
import { WorkspaceSettingsStore, makeMcpToolKey } from '../../../desktop/src/server/workspace/workspace-settings-store.ts';
import type { CliSubcommandResult } from './models-config.cmd.ts';

export interface McpImportCommandOptions {
  cwd?: string; dbPath?: string; globalDir?: string; globalDbPath?: string;
  mcpGlobalPath?: string; homeDir?: string; disableHostDiscovery?: boolean;
  customDirs?: Partial<Record<ExternalSourceId, string>>; masterPassphrase?: string;
  json?: boolean; trust?: boolean; source?: string; readOnly?: boolean; forkable?: boolean;
}

const VALID_SOURCES = new Set<ExternalSourceId>(['antigravity', 'claude-code', 'codex']);
const openReg = (o: McpImportCommandOptions) =>
  new GlobalRegistryService({ globalDbPath: o.globalDbPath ?? (o.globalDir ? join(o.globalDir, 'global.db') : undefined), masterPassphrase: o.masterPassphrase });

function fmtTable(headers: string[], rows: string[][]): string {
  const all = [headers, ...rows], w = headers.map((_, c) => all.reduce((m, r) => Math.max(m, (r[c] ?? '').length), 0));
  return all.map((r) => r.map((v, c) => v.padEnd(w[c])).join(' | ')).join('\n');
}

function extractFlags(args: string[], valFlags: readonly string[], boolFlags: readonly string[]) {
  const pos: string[] = [], vals: Record<string, string> = {}, bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (boolFlags.includes(t)) { bools.add(t); continue; }
    const eq = t.indexOf('=');
    if (eq > 0 && valFlags.includes(t.slice(0, eq))) { vals[t.slice(0, eq)] = t.slice(eq + 1); continue; }
    if (valFlags.includes(t) && i + 1 < args.length) { vals[t] = args[++i]!; continue; }
    pos.push(t);
  }
  return { pos, vals, bools };
}

/** Handles `matrix mcp <list|inspect|enable|disable|call>` with workspace trust & DLP scrubbing. */
export async function runMatrixMcpCommand(args: string[], opts: McpImportCommandOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, bools } = extractFlags(rest, [], ['--json', '--trust']);
  const json = Boolean(opts.json) || bools.has('--json'), trust = Boolean(opts.trust) || bools.has('--trust');
  const cwd = resolve(opts.cwd ?? process.cwd()), wsStore = new WorkspaceSettingsStore(cwd);
  const mcpGlobalPath = opts.mcpGlobalPath ?? (opts.globalDir ? join(opts.globalDir, 'mcp.json') : undefined);
  const mcp = new McpRegistryService(cwd, { homeDir: opts.homeDir, mcpGlobalPath, disableHostDiscovery: opts.disableHostDiscovery });
  try {
    if (sub === 'list') {
      const servers = mcp.listCatalog(wsStore.getSettings());
      if (json) return { exitCode: 0, stdout: JSON.stringify(servers, null, 2), stderr: '' };
      if (servers.length === 0) return { exitCode: 0, stdout: 'Matrix MCP Servers (0)\n  (no MCP servers configured)', stderr: '' };
      const rows = servers.map((s) => [s.serverId, s.scope, s.transport, s.enabled ? 'enabled' : 'disabled', String(s.pinnedTools.length), String(s.resources?.length ?? 0), String(s.prompts?.length ?? 0)]);
      return { exitCode: 0, stdout: `Matrix MCP Servers (${servers.length})\n${fmtTable(['Server ID', 'Scope', 'Transport', 'State', 'Tools', 'Resources', 'Prompts'], rows)}`, stderr: '' };
    }
    if (sub === 'inspect') {
      const serverId = pos[0];
      if (!serverId) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix mcp inspect <serverId> [--trust] [--json]' };
      if (trust) {
        const cur = new Set(wsStore.getSettings().trustedWorkspaceMcpServers ?? []);
        if (!cur.has(serverId)) { cur.add(serverId); wsStore.updateSettings({ trustedWorkspaceMcpServers: [...cur] }); }
      }
      const ws = wsStore.getSettings();
      const res = await mcp.inspectServer(serverId, { trustWorkspaceServer: trust, trustedWorkspaceServers: ws.trustedWorkspaceMcpServers, workspaceOverlay: ws });
      if (json) return { exitCode: 0, stdout: JSON.stringify(res, null, 2), stderr: '' };
      return {
        exitCode: 0, stderr: '',
        stdout: [
          `MCP Server: ${res.serverId} [${res.scope}/${res.transport}] source=${res.source}${res.error ? ` error="${res.error}"` : ''}`,
          `  Tools (${res.pinnedTools.length}): ${res.pinnedTools.map((t) => `${t.name}${t.enabled === false ? '(off)' : ''}`).join(', ') || '(none)'}`,
          `  Resources (${res.resources?.length ?? 0}): ${(res.resources ?? []).map((r) => r.uri).join(', ') || '(none)'}`,
          `  Prompts (${res.prompts?.length ?? 0}): ${(res.prompts ?? []).map((p) => p.name).join(', ') || '(none)'}`,
        ].join('\n'),
      };
    }
    if (sub === 'enable' || sub === 'disable') {
      const [serverId, toolName] = pos;
      if (!serverId) return { exitCode: 1, stdout: '', stderr: `Usage: matrix mcp ${sub} <serverId> [toolName]` };
      const enabled = sub === 'enable', ws = wsStore.getSettings(), existing = mcp.getServer(serverId, ws);
      if (!existing) return { exitCode: 1, stdout: '', stderr: `Unknown MCP server "${serverId}".` };
      if (toolName) {
        const key = makeMcpToolKey(serverId, toolName), next = new Set(ws.disabledMcpTools ?? []);
        if (enabled) next.delete(key); else next.add(key);
        wsStore.updateSettings({ disabledMcpTools: [...next] });
        mcp.setToolEnabled(serverId, toolName, enabled);
        const upd = mcp.getServer(serverId, wsStore.getSettings());
        return { exitCode: 0, stdout: json ? JSON.stringify(upd, null, 2) : `${enabled ? 'Enabled' : 'Disabled'} MCP tool ${serverId}::${toolName}`, stderr: '' };
      }
      const dis = new Set(ws.disabledMcpServers ?? []);
      if (enabled) dis.delete(serverId); else dis.add(serverId);
      wsStore.updateSettings({ disabledMcpServers: [...dis] });
      if (enabled && !existing.enabled && (existing.scope === 'workspace' || existing.scope === 'global')) {
        mcp.upsertServer({ serverId, scope: existing.scope, transport: existing.transport, mode: existing.mode, enabled: true });
      }
      const upd = mcp.getServer(serverId, wsStore.getSettings());
      return { exitCode: 0, stdout: json ? JSON.stringify(upd, null, 2) : `${enabled ? 'Enabled' : 'Disabled'} MCP server ${serverId}`, stderr: '' };
    }
    if (sub === 'call') {
      const [serverId, toolName, rawArgs] = pos;
      if (!serverId || !toolName) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix mcp call <serverId> <toolName> [jsonArgs]' };
      let parsedArgs: Record<string, unknown> = {};
      if (rawArgs) {
        const cand = JSON.parse(rawArgs) as unknown;
        if (!cand || typeof cand !== 'object' || Array.isArray(cand)) throw new Error('jsonArgs must be a JSON object.');
        parsedArgs = cand as Record<string, unknown>;
      }
      const ws = wsStore.getSettings(), reg = openReg(opts);
      try {
        const res = await mcp.callTool(serverId, toolName, parsedArgs, {
          dlpFirewall: reg.vault.dlpFirewall, trustedWorkspaceServers: ws.trustedWorkspaceMcpServers,
          workspaceTrusted: trust || Boolean(ws.trustedWorkspaceMcpServers?.includes(serverId)),
        });
        if (!res.ok) return { exitCode: 1, stdout: json ? JSON.stringify(res, null, 2) : '', stderr: res.error ?? 'MCP tool call failed.' };
        return { exitCode: 0, stdout: json ? JSON.stringify(res, null, 2) : (res.text || JSON.stringify(res.content, null, 2)), stderr: '' };
      } finally { reg.close(); }
    }
    return { exitCode: 2, stdout: '', stderr: `Unknown mcp subcommand "${sub ?? ''}". Expected "list", "inspect", "enable", "disable", or "call".` };
  } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }; }
}

/** Handles `matrix import <list|run>` discovering and importing Antigravity, Claude Code, and Codex conversations. */
export async function runMatrixImportCommand(args: string[], opts: McpImportCommandOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, vals, bools } = extractFlags(rest, ['--source'], ['--json', '--read-only', '--forkable']);
  const json = Boolean(opts.json) || bools.has('--json'), cwd = resolve(opts.cwd ?? process.cwd());
  try {
    if (sub === 'list') {
      const source = (vals['--source'] ?? opts.source ?? 'all') as ExternalSourceId | 'all';
      if (source !== 'all' && !VALID_SOURCES.has(source)) return { exitCode: 1, stdout: '', stderr: `Invalid source "${source}". Expected: all, antigravity, claude-code, codex` };
      const items = await listExternalConversations({ source, workspaceDir: cwd, customDirs: opts.customDirs });
      if (json) return { exitCode: 0, stdout: JSON.stringify(items, null, 2), stderr: '' };
      if (items.length === 0) return { exitCode: 0, stdout: 'External Conversations (0)\n  (none discovered)', stderr: '' };
      const rows = items.map((c) => [c.source, c.externalId, c.matchesWorkspace ? 'yes' : 'no', String(c.turnCount), (c.updatedAt ?? '').slice(0, 19), c.title.slice(0, 48)]);
      return { exitCode: 0, stdout: `External Conversations (${items.length})\n${fmtTable(['Source', 'External ID', 'Match', 'Turns', 'Updated', 'Title'], rows)}`, stderr: '' };
    }
    if (sub === 'run') {
      const [srcRaw, idOrPath] = pos;
      if (!srcRaw || !idOrPath) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix import run <antigravity|claude-code|codex> <idOrFilePath> [--read-only|--forkable] [--json]' };
      if (!VALID_SOURCES.has(srcRaw as ExternalSourceId)) return { exitCode: 1, stdout: '', stderr: `Invalid source "${srcRaw}". Expected: antigravity, claude-code, codex` };
      const source = srcRaw as ExternalSourceId, dbPath = opts.dbPath ?? join(cwd, '.matrix', 'matrix.db');
      if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) mkdirSync(dirname(dbPath), { recursive: true });
      const reg = openReg(opts), db = new MatrixDatabase(dbPath);
      try {
        applyMigrations(db);
        const mode: ImportedGraphMode = (bools.has('--read-only') || opts.readOnly) ? 'read-only'
          : (bools.has('--forkable') || opts.forkable) ? 'forkable' : reg.settings.getGlobalSettings().importedGraphMode;
        const dagRepo = new DagRepository(db), turnsRepo = new TurnsRepository(db), projectGraph = new ProjectGraphService(cwd);
        const projectId = resolveWorkspaceProjectId(db);
        const absFile = existsSync(idOrPath) ? resolve(idOrPath) : (existsSync(resolve(cwd, idOrPath)) ? resolve(cwd, idOrPath) : undefined);
        const res = await importExternalConversation({
          source, ...(absFile ? { filePath: absFile } : { externalId: idOrPath }), mode, projectId,
          workspaceDir: cwd, dagRepo, turnsRepo, projectGraph, db, dlpFirewall: reg.vault.dlpFirewall, customDirs: opts.customDirs,
        });
        if (json) return { exitCode: 0, stdout: JSON.stringify(res, null, 2), stderr: '' };
        const tag = `${res.readOnly ? 'read-only' : 'forkable'}${res.alreadyImported ? ', already imported' : ''}`;
        return { exitCode: 0, stdout: `Imported ${res.source} -> root ${res.rootNodeId} (${res.nodeIds.length} node(s), ${res.edgeCount} edge(s), ${res.turnCount} turn(s), ${tag})`, stderr: '' };
      } finally { db.close(); reg.close(); }
    }
    return { exitCode: 2, stdout: '', stderr: `Unknown import subcommand "${sub ?? ''}". Expected "list" or "run".` };
  } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }; }
}
