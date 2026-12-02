/**
 * @fileoverview CLI parity helpers for `matrix mcp <import|status|logs|restart>`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  importSelectedMcpServers, parseRawMcpJson, sanitizeImportCandidate, scanImportSources, type McpImportCandidate,
} from '../../../desktop/src/server/customizations/mcp-import-wizard.helper.ts';
import { sealImportCandidateSecrets } from '../../../desktop/src/server/customizations/mcp-vault-secrets.helper.ts';
import type { McpRegistryScope, McpWorkspaceOverlay } from '../../../desktop/src/server/customizations/mcp-registry.helper.ts';
import type { McpRegistryService } from '../../../desktop/src/server/customizations/mcp-registry-service.ts';
import type { GlobalRegistryService } from '../../../desktop/src/server/registry/global-registry-service.ts';
import type { CliSubcommandResult } from './models-config.cmd.ts';

export interface McpCliSubcommandContext {
  cwd: string;
  json: boolean;
  mcp: McpRegistryService;
  reg: GlobalRegistryService;
  ws: McpWorkspaceOverlay;
}

const HOST_SOURCES = new Set(['all', 'antigravity', 'claude-desktop', 'cursor', 'vscode', 'codex']);

export function fmtTable(headers: string[], rows: string[][]): string {
  const all = [headers, ...rows], w = headers.map((_, c) => all.reduce((m, r) => Math.max(m, (r[c] ?? '').length), 0));
  return all.map((r) => r.map((v, c) => v.padEnd(w[c])).join(' | ')).join('\n');
}

export function extractFlags(args: string[], valFlags: readonly string[], boolFlags: readonly string[]) {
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

/** Handles `matrix mcp import <source|json|file> [--scope global|workspace] [--select ids] [--dry-run] [--json]`. */
export async function runMcpImportSubcommand(args: string[], ctx: McpCliSubcommandContext): Promise<CliSubcommandResult> {
  const { pos, vals, bools } = extractFlags(args, ['--scope', '--select', '--ids'], ['--json', '--include-disabled', '--dry-run', '--all']);
  const json = ctx.json || bools.has('--json');
  const scopeRaw = vals['--scope'] ?? 'global';
  if (scopeRaw !== 'global' && scopeRaw !== 'workspace') {
    return { exitCode: 1, stdout: '', stderr: `Invalid scope "${scopeRaw}". Expected "global" or "workspace".` };
  }
  const scope = scopeRaw as McpRegistryScope;
  const target = (pos[0] ?? 'all').trim();
  const existingIds = ctx.mcp.listCatalog(ctx.ws).map((s) => s.serverId);

  let candidates: McpImportCandidate[];
  if (target.startsWith('{')) {
    candidates = parseRawMcpJson(target, { existingIds });
  } else {
    const absFile = existsSync(target) ? resolve(target) : (existsSync(resolve(ctx.cwd, target)) ? resolve(ctx.cwd, target) : '');
    if (absFile) {
      candidates = parseRawMcpJson(readFileSync(absFile, 'utf8'), { existingIds });
    } else {
      const src = target === 'claude' ? 'claude-desktop' : target;
      if (!HOST_SOURCES.has(src)) {
        return { exitCode: 1, stdout: '', stderr: `Invalid MCP import source "${target}". Expected all, antigravity, claude-desktop, cursor, vscode, codex, a JSON file, or raw JSON.` };
      }
      const scanned = scanImportSources({ homeDir: ctx.mcp.getHomeDir(), workspaceDir: ctx.cwd }, ctx.mcp);
      candidates = scanned.filter((c) => (src === 'all' || c.source === src) && (bools.has('--include-disabled') || c.enabled !== false));
    }
  }

  const selectRaw = vals['--select'] ?? vals['--ids'];
  const selectedIds = selectRaw
    ? selectRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : (bools.has('--all') ? candidates.map((c) => c.serverId) : undefined);

  if (bools.has('--dry-run')) {
    if (json) return { exitCode: 0, stdout: JSON.stringify(candidates.map(sanitizeImportCandidate), null, 2), stderr: '' };
    if (candidates.length === 0) return { exitCode: 0, stdout: 'MCP Import Candidates (0)\n  (none discovered)', stderr: '' };
    const rows = candidates.map((c) => [c.serverId, c.source, c.transport, c.hasInlineSecrets ? c.inlineSecretKeys.join(',') : 'none', c.alreadyConfigured ? 'yes' : 'no']);
    return { exitCode: 0, stdout: `MCP Import Candidates (${candidates.length})\n${fmtTable(['Server ID', 'Source', 'Transport', 'Secrets', 'Exists'], rows)}`, stderr: '' };
  }

  const sealed = await sealImportCandidateSecrets(candidates, {
    selectedIds, vaultSecrets: ctx.reg.vault.secrets, dlpFirewall: ctx.reg.vault.dlpFirewall,
  });
  const res = importSelectedMcpServers(ctx.mcp, sealed, { scope, ...(selectedIds ? { selectedIds } : {}) });
  if (json) return { exitCode: 0, stdout: JSON.stringify(res, null, 2), stderr: '' };
  return {
    exitCode: 0, stderr: '',
    stdout: `Imported ${res.importedIds.length} MCP server(s) to ${res.scope}: ${res.importedIds.join(', ') || '(none)'}${res.skippedIds.length ? ` (skipped ${res.skippedIds.length})` : ''}`,
  };
}

/** Handles `matrix mcp status [--json]` showing live health, pool scope, approval policy, and log counts. */
export function runMcpStatusSubcommand(args: string[], ctx: McpCliSubcommandContext): CliSubcommandResult {
  const { bools } = extractFlags(args, [], ['--json']);
  const json = ctx.json || bools.has('--json');
  const servers = ctx.mcp.listCatalog(ctx.ws);
  const diags = new Map(ctx.mcp.getDiagnostics().map((d) => [d.serverId, d]));
  const rows = servers.map((s) => {
    const d = diags.get(s.serverId);
    return {
      serverId: s.serverId, scope: s.scope, transport: s.transport,
      poolScope: s.scope === 'global' && !s.perWorkspace ? 'global' : 'workspace',
      status: d?.status ?? 'stopped', enabled: s.enabled,
      approvalPolicy: s.approvalPolicy ?? 'ask-all',
      toolCount: s.pinnedTools.length, logCount: d?.logCount ?? 0,
      ...(d?.lastError ? { lastError: d.lastError } : {}),
      ...(d?.pid !== undefined ? { pid: d.pid } : {}),
      ...(d?.sessionId ? { sessionId: d.sessionId } : {}),
    };
  });
  if (json) return { exitCode: 0, stdout: JSON.stringify(rows, null, 2), stderr: '' };
  if (rows.length === 0) return { exitCode: 0, stdout: 'Matrix MCP Status (0)\n  (no MCP servers configured)', stderr: '' };
  const tableRows = rows.map((r) => [r.serverId, String(r.scope), r.transport, r.poolScope, r.status, r.approvalPolicy, String(r.toolCount), String(r.logCount)]);
  return { exitCode: 0, stdout: `Matrix MCP Status (${rows.length})\n${fmtTable(['Server ID', 'Scope', 'Transport', 'Pool', 'Health', 'Approval', 'Tools', 'Logs'], tableRows)}`, stderr: '' };
}

/** Handles `matrix mcp logs <serverId> [--limit N] [--json]` returning DLP-scrubbed logs. */
export function runMcpLogsSubcommand(args: string[], ctx: McpCliSubcommandContext): CliSubcommandResult {
  const { pos, vals, bools } = extractFlags(args, ['--limit'], ['--json']);
  const json = ctx.json || bools.has('--json');
  const serverId = pos[0];
  if (!serverId) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix mcp logs <serverId> [--limit N] [--json]' };
  if (!ctx.mcp.getServer(serverId, ctx.ws)) return { exitCode: 1, stdout: '', stderr: `Unknown MCP server "${serverId}".` };
  const rawLimit = vals['--limit'] ? Number(vals['--limit']) : undefined;
  const logs = ctx.mcp.getLogs(serverId, rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : undefined);
  if (json) return { exitCode: 0, stdout: JSON.stringify({ serverId, logs }, null, 2), stderr: '' };
  if (logs.length === 0) return { exitCode: 0, stdout: `MCP Logs: ${serverId} (0 entries)`, stderr: '' };
  const lines = logs.map((l) => `[${l.timestamp}] [${l.stream}/${l.level}] ${l.message}`);
  return { exitCode: 0, stdout: `MCP Logs: ${serverId} (${logs.length} entries)\n${lines.join('\n')}`, stderr: '' };
}

/** Handles `matrix mcp restart <serverId> [--json]` closing pooled stdio/HTTP sessions cleanly. */
export async function runMcpRestartSubcommand(args: string[], ctx: McpCliSubcommandContext): Promise<CliSubcommandResult> {
  const { pos, bools } = extractFlags(args, [], ['--json']);
  const json = ctx.json || bools.has('--json');
  const serverId = pos[0];
  if (!serverId) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix mcp restart <serverId> [--json]' };
  const res = await ctx.mcp.restartServer(serverId);
  if (json) return { exitCode: 0, stdout: JSON.stringify(res, null, 2), stderr: '' };
  return { exitCode: 0, stdout: `Restarted MCP server ${res.serverId} (pool=${res.poolKey}, status=${res.status})`, stderr: '' };
}
