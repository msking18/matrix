/**
 * @fileoverview Headless CLI command handlers for `matrix models`, `matrix config`,
 * and `matrix memory` backed by `~/.matrix/global.db` and `.ag-memory-mcp`.
 */

import { join } from 'node:path';
import type { ProviderId, ThinkingLevel } from '../../../../packages/shared-types/src/index.ts';
import { CustomizationsScanner, GlobalRegistryService, discoverModelsForStoredKey } from '../../../../packages/agent-runtime/src/index.ts';
import { DEFAULT_MATRIX_SETTINGS, type MatrixSettingsPatch } from '../../../desktop/src/server/registry/global-settings-store.ts';
import { isValidProviderId, SUPPORTED_PROVIDERS } from './daemon-keys.cmd.ts';

export interface CliSubcommandResult { exitCode: number; stdout: string; stderr: string; }
export interface ModelsConfigCommandOptions {
  cwd?: string; globalDir?: string; globalDbPath?: string; masterPassphrase?: string; agMemoryDataDir?: string;
  json?: boolean; provider?: ProviderId; thinkingLevel?: ThinkingLevel; scope?: 'all' | 'project' | 'global';
}

const THINKING_LEVELS = new Set<ThinkingLevel>(['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
const MEMORY_SCOPES = new Set(['all', 'project', 'global']);

const openReg = (o: ModelsConfigCommandOptions) =>
  new GlobalRegistryService({ globalDbPath: o.globalDbPath ?? (o.globalDir ? join(o.globalDir, 'global.db') : undefined), masterPassphrase: o.masterPassphrase });

function parseFlags(args: string[], valueFlags: readonly string[]) {
  const pos: string[] = [], flags: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === '--json') { json = true; continue; }
    const eq = t.indexOf('=');
    if (eq > 0 && valueFlags.includes(t.slice(0, eq))) { flags[t.slice(0, eq)] = t.slice(eq + 1); continue; }
    if (valueFlags.includes(t) && i + 1 < args.length) { flags[t] = args[++i]!; continue; }
    pos.push(t);
  }
  return { pos, flags, json };
}

function fmtTable(headers: string[], rows: string[][]): string {
  const all = [headers, ...rows], w = headers.map((_, c) => all.reduce((m, r) => Math.max(m, (r[c] ?? '').length), 0));
  return all.map((r) => r.map((v, c) => v.padEnd(w[c])).join(' | ')).join('\n');
}

function getByPath(obj: unknown, keyPath: string): unknown {
  let cur: unknown = obj;
  for (const part of keyPath.split('.')) {
    if (cur == null || typeof cur !== 'object' || !(part in (cur as Record<string, unknown>))) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function parseTyped(raw: string, tpl: unknown): unknown {
  if (typeof tpl === 'boolean') {
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    throw new Error(`Expected boolean ("true" or "false"), got "${raw}".`);
  }
  if (typeof tpl === 'number') { const n = Number(raw); if (!Number.isFinite(n)) throw new Error(`Expected numeric value, got "${raw}".`); return n; }
  return typeof tpl === 'object' && tpl !== null ? JSON.parse(raw) : raw;
}

/** Handles `matrix models <list|discover|default>` against `~/.matrix/global.db`. */
export async function runMatrixModelsCommand(args: string[], opts: ModelsConfigCommandOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, flags, json: flagJson } = parseFlags(rest, ['--provider', '--thinking']);
  const json = Boolean(opts.json) || flagJson, prov = flags['--provider'] ?? opts.provider;
  if (prov && !isValidProviderId(prov)) return { exitCode: 1, stdout: '', stderr: `Invalid provider "${prov}". Supported: ${SUPPORTED_PROVIDERS.join(', ')}` };

  const reg = openReg(opts);
  try {
    if (sub === 'list') {
      const models = reg.vault.keysRepo.listDiscoveredModels(prov ? { provider: prov as ProviderId } : undefined);
      if (json) return { exitCode: 0, stdout: JSON.stringify(models, null, 2), stderr: '' };
      if (models.length === 0) return { exitCode: 0, stdout: 'Matrix Models (0)\n  (no discovered models)', stderr: '' };
      const rows = models.map((m) => [m.provider, m.modelId, m.displayName, String(m.contextWindow), m.supportsTools ? 'yes' : 'no', m.supportsThinking ? 'yes' : 'no']);
      return { exitCode: 0, stdout: `Matrix Models (${models.length})\n${fmtTable(['Provider', 'Model ID', 'Display Name', 'Context', 'Tools', 'Thinking'], rows)}`, stderr: '' };
    }
    if (sub === 'discover') {
      const keys = reg.vault.keysRepo.listKeys().filter((k) => k.status === 'ACTIVE' && (!prov || k.provider === prov));
      if (keys.length === 0) return { exitCode: 0, stdout: json ? '[]' : 'No active API keys found to discover models.', stderr: '' };
      const results = [];
      for (const key of keys) {
        const r = await discoverModelsForStoredKey(key.id, reg.vault.enclave, reg.vault.keysRepo);
        results.push({ apiKeyId: key.id, label: key.label, provider: r.provider, source: r.source, count: r.models.length, models: r.models });
      }
      if (json) return { exitCode: 0, stdout: JSON.stringify(results, null, 2), stderr: '' };
      return { exitCode: 0, stdout: `Model Discovery Complete\n${results.map((r) => `[${r.provider}] ${r.label} (${r.source}): ${r.count} model(s)`).join('\n')}`, stderr: '' };
    }
    if (sub === 'default') {
      const [provider, modelId] = pos;
      if (!provider || !modelId) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix models default <provider> <modelId> [--thinking <level>]' };
      if (!isValidProviderId(provider)) return { exitCode: 1, stdout: '', stderr: `Invalid provider "${provider}". Supported: ${SUPPORTED_PROVIDERS.join(', ')}` };
      const thinking = flags['--thinking'] ?? opts.thinkingLevel;
      if (thinking && !THINKING_LEVELS.has(thinking as ThinkingLevel)) return { exitCode: 1, stdout: '', stderr: `Invalid thinking level "${thinking}". Expected: auto, off, low, medium, high, xhigh, max` };
      const updated = reg.settings.updateGlobalSettings({ orchestration: { orchestrator: { provider, modelId, ...(thinking ? { thinkingLevel: thinking as ThinkingLevel } : {}) } } });
      const o = updated.orchestration.orchestrator;
      return { exitCode: 0, stdout: json ? JSON.stringify(o, null, 2) : `Default orchestrator model set to ${o.provider}/${o.modelId} (thinking: ${o.thinkingLevel ?? 'auto'})`, stderr: '' };
    }
    return { exitCode: 2, stdout: '', stderr: `Unknown models subcommand "${sub ?? ''}". Expected "list", "discover", or "default".` };
  } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }; } finally { reg.close(); }
}

/** Handles `matrix config <get|set>` against `~/.matrix/global.db` `GlobalSettingsStore`. */
export async function runMatrixConfigCommand(args: string[], opts: ModelsConfigCommandOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, json: flagJson } = parseFlags(rest, []);
  const json = Boolean(opts.json) || flagJson;
  const reg = openReg(opts);
  try {
    if (sub === 'get') {
      const settings = reg.settings.getGlobalSettings(), key = pos[0];
      if (!key) return { exitCode: 0, stdout: JSON.stringify(settings, null, 2), stderr: '' };
      const val = getByPath(settings, key);
      if (val === undefined) return { exitCode: 1, stdout: '', stderr: `Unknown config key "${key}".` };
      return { exitCode: 0, stdout: json ? JSON.stringify({ [key]: val }, null, 2) : (typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val)), stderr: '' };
    }
    if (sub === 'set') {
      const [key, rawVal] = pos;
      if (!key || rawVal === undefined) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix config set <key> <value>' };
      const tpl = getByPath(DEFAULT_MATRIX_SETTINGS, key);
      if (tpl === undefined) return { exitCode: 1, stdout: '', stderr: `Unknown config key "${key}".` };
      const parts = key.split('.'), patch: Record<string, unknown> = {};
      let cur = patch;
      for (let i = 0; i < parts.length - 1; i++) { const next: Record<string, unknown> = {}; cur[parts[i]!] = next; cur = next; }
      cur[parts[parts.length - 1]!] = parseTyped(rawVal, tpl);
      const saved = getByPath(reg.settings.updateGlobalSettings(patch as MatrixSettingsPatch), key);
      return { exitCode: 0, stdout: json ? JSON.stringify({ [key]: saved }, null, 2) : `Updated ${key} = ${typeof saved === 'object' ? JSON.stringify(saved) : String(saved)}`, stderr: '' };
    }
    return { exitCode: 2, stdout: '', stderr: `Unknown config subcommand "${sub ?? ''}". Expected "get" or "set".` };
  } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }; } finally { reg.close(); }
}

/** Handles `matrix memory <status|search>` querying `.ag-memory-mcp` via `CustomizationsScanner`. */
export async function runMatrixMemoryCommand(args: string[], opts: ModelsConfigCommandOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, flags, json: flagJson } = parseFlags(rest, ['--scope', '--limit']);
  const json = Boolean(opts.json) || flagJson;
  const scanner = new CustomizationsScanner(opts.cwd ?? process.cwd(), { agMemoryDataDir: opts.agMemoryDataDir });
  if (sub === 'status') {
    const r = scanner.searchAllMemory({ scope: 'all', limit: 50 });
    if (json) return { exitCode: 0, stdout: JSON.stringify(r, null, 2), stderr: '' };
    return {
      exitCode: 0, stderr: '',
      stdout: `Matrix Memory Status (.ag-memory-mcp)\n  Project Initialized: ${r.projectInitialized ? 'yes' : 'no'}\n  Project Nodes:       ${r.projectNodes.length}\n  Global Available:    ${r.globalAvailable ? 'yes' : 'no'}\n  Global Nodes:        ${r.globalNodes.length}\n  Active Dead-Ends:    ${r.deadEnds.length}`,
    };
  }
  if (sub === 'search') {
    const query = pos.join(' ').trim();
    if (!query) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix memory search <query> [--scope all|project|global]' };
    const scope = (flags['--scope'] ?? opts.scope ?? 'all') as 'all' | 'project' | 'global';
    if (!MEMORY_SCOPES.has(scope)) return { exitCode: 1, stdout: '', stderr: `Invalid memory scope "${scope}". Expected: all, project, global` };
    const r = scanner.searchAllMemory({ query, scope, limit: flags['--limit'] ? Math.max(1, Number(flags['--limit']) || 20) : 20 });
    if (json) return { exitCode: 0, stdout: JSON.stringify(r, null, 2), stderr: '' };
    const lines = [`Memory Search "${query}" (scope=${scope}) — ${r.projectNodes.length} project, ${r.globalNodes.length} global, ${r.deadEnds.length} dead-end(s)`];
    for (const n of r.projectNodes) lines.push(`  [project/${n.category}] ${n.title} — ${n.summary.slice(0, 100)}`);
    for (const n of r.globalNodes) lines.push(`  [global/${n.category}] ${n.title} — ${n.summary.slice(0, 100)}`);
    for (const d of r.deadEnds) lines.push(`  [dead-end/${d.status}] ${d.errorPattern} — ${d.rootCause.slice(0, 100)}`);
    return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
  }
  return { exitCode: 2, stdout: '', stderr: `Unknown memory subcommand "${sub ?? ''}". Expected "status" or "search".` };
}
