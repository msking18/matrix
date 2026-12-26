/**
 * @fileoverview Headless CLI command handlers for `matrix keys` (`list`, `add`, `remove`)
 * enforcing Zero-Trust Vault sealing, DLP redaction, `--stdin` ingestion, and Global Vault fallback.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ApiKeyRecord, ApiKeyStatus, ProviderId } from '../../../../packages/shared-types/src/index.ts';
import {
  DlpSecretFirewall,
  VaultEnclave,
  extractKeyHint,
  resolveKeyDirForDbPath,
  resolveOrCreateOsKeychainSecret,
} from '../../../../packages/security-vault/src/index.ts';
import { ApiKeysRepository, MatrixDatabase, UsageLedgerRepository, applyMigrations } from '../../../../packages/storage/src/index.ts';
import { GlobalRegistryService } from '../../../../packages/agent-runtime/src/index.ts';

/** Canonical list of supported Matrix LLM provider identifiers. */
export const SUPPORTED_PROVIDERS: readonly ProviderId[] = [
  'gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras',
  'ollama', 'lm-studio', 'llama-cpp', 'vllm',
];

export interface VaultRoutingOptions {
  dbPath?: string; explicitDb?: boolean; globalDir?: string; globalDbPath?: string; masterPassphrase?: string;
}
export interface KeysListCommandOptions extends VaultRoutingOptions { projectPath?: string; json?: boolean; }
export interface MaskedCliKeySummary {
  id: string; provider: ProviderId; label: string; keyHint: string; status: ApiKeyStatus;
  dailyBudgetUsd: number | null; monthlyBudgetUsd: number | null; dailySpendUsd: number; monthlySpendUsd: number;
}
export interface KeysListCommandResult { output: string; keys: MaskedCliKeySummary[]; }
export interface KeysAddCommandOptions extends VaultRoutingOptions {
  provider: ProviderId; label: string; plaintextKey: string; dailyBudgetUsd?: number; monthlyBudgetUsd?: number;
}
export interface KeysAddCommandResult { id: string; provider: ProviderId; label: string; keyHint: string; status: ApiKeyStatus; output: string; }
export interface KeysRemoveCommandOptions extends VaultRoutingOptions { id: string; }
export interface KeysRemoveCommandResult { id: string; deleted: boolean; output: string; }
export interface KeysDispatchOptions extends VaultRoutingOptions {
  cwd?: string; json?: boolean; stdin?: boolean | string | NodeJS.ReadableStream;
}

/** Type guard verifying that `value` is a supported {@link ProviderId}. */
export function isValidProviderId(value: string): value is ProviderId {
  return (SUPPORTED_PROVIDERS as readonly string[]).includes(value);
}

const useGlobal = (o: VaultRoutingOptions): boolean => o.explicitDb === false || !o.dbPath;
const globalDbOf = (o: VaultRoutingOptions): string | undefined => o.globalDbPath ?? (o.globalDir ? join(o.globalDir, 'global.db') : undefined);
const fmtCap = (s: number, b: number | null): string => `$${s.toFixed(4)}/${b === null ? '-' : `$${b.toFixed(2)}`}`;

function fmtTable(headers: string[], rows: string[][]): string[] {
  const all = [headers, ...rows], w = headers.map((_, c) => all.reduce((m, r) => Math.max(m, (r[c] ?? '').length), 0));
  return all.map((r) => r.map((v, c) => v.padEnd(w[c])).join(' | '));
}

/** Reads a plaintext secret from stdin without leaking it into shell argv/history. */
export async function readSecretFromStdin(stream: NodeJS.ReadableStream = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '').trim();
}

/** Lists stored API keys with strictly masked hints and spend caps (Global Vault by default, or explicit `--db`). */
export function runMatrixKeysListCommand(options: KeysListCommandOptions): KeysListCommandResult {
  const now = new Date().toISOString(), day = now.slice(0, 10), month = now.slice(0, 7);
  let keys: MaskedCliKeySummary[];
  if (useGlobal(options)) {
    const reg = new GlobalRegistryService({ globalDbPath: globalDbOf(options), masterPassphrase: options.masterPassphrase });
    try {
      keys = reg.vault.keysRepo.listKeys().map((r) => ({
        id: r.id, provider: r.provider, label: r.label, keyHint: r.keyHint, status: r.status,
        dailyBudgetUsd: r.dailyBudgetUsd ?? null, monthlyBudgetUsd: r.monthlyBudgetUsd ?? null, dailySpendUsd: 0, monthlySpendUsd: 0,
      }));
    } finally { reg.close(); }
  } else {
    const db = new MatrixDatabase(options.dbPath!);
    try {
      applyMigrations(db);
      const usageRepo = new UsageLedgerRepository(db);
      keys = new ApiKeysRepository(db).listKeys().map((r) => {
        const t = usageRepo.getKeyPeriodTotals(r.id, day, month);
        return {
          id: r.id, provider: r.provider, label: r.label, keyHint: r.keyHint, status: r.status,
          dailyBudgetUsd: r.dailyBudgetUsd ?? null, monthlyBudgetUsd: r.monthlyBudgetUsd ?? null,
          dailySpendUsd: t.dailySpendUsd, monthlySpendUsd: t.monthlySpendUsd,
        };
      });
    } finally { db.close(); }
  }
  if (options.json) return { output: JSON.stringify(keys, null, 2), keys };
  const scope = useGlobal(options) ? ' — global' : (options.projectPath ? ` — ${options.projectPath}` : '');
  const lines = [`Matrix Vault Keys${scope} (${keys.length})`];
  if (keys.length === 0) lines.push('  (no API keys stored)');
  else lines.push(...fmtTable(['ID', 'Provider', 'Label', 'Hint', 'Status', 'Daily', 'Monthly'], keys.map((k) => [
    k.id, k.provider, k.label, k.keyHint, k.status, fmtCap(k.dailySpendUsd, k.dailyBudgetUsd), fmtCap(k.monthlySpendUsd, k.monthlyBudgetUsd),
  ])));
  return { output: lines.join('\n'), keys };
}

/** Seals a plaintext API key inside `VaultEnclave`, registers its DLP fingerprint, and persists masked metadata. */
export function runMatrixKeysAddCommand(options: KeysAddCommandOptions): KeysAddCommandResult {
  if (!isValidProviderId(options.provider)) throw new Error(`Unsupported provider "${options.provider}". Expected one of: ${SUPPORTED_PROVIDERS.join(', ')}`);
  const label = options.label.trim();
  if (!label) throw new Error('API key label must be non-empty');
  if (!options.plaintextKey.trim()) throw new Error('API key secret must be non-empty');

  const id = `key_${randomUUID()}`, dlp = new DlpSecretFirewall();
  dlp.registerSecret(id, options.plaintextKey);
  let enc: Uint8Array | undefined, db: MatrixDatabase | undefined, reg: GlobalRegistryService | undefined, localEnclave: VaultEnclave | undefined;
  try {
    if (useGlobal(options)) {
      reg = new GlobalRegistryService({ globalDbPath: globalDbOf(options), masterPassphrase: options.masterPassphrase });
      enc = reg.vault.enclave.encryptSecret(options.plaintextKey);
    } else {
      const keyRes = resolveOrCreateOsKeychainSecret({
        keyDir: resolveKeyDirForDbPath(options.dbPath!),
        explicitPassphrase: options.masterPassphrase,
      });
      try { localEnclave = new VaultEnclave(keyRes.secret); } finally { keyRes.secret.fill(0); }
      enc = localEnclave.encryptSecret(options.plaintextKey);
    }
    const rec: ApiKeyRecord = {
      id, provider: options.provider, label, encryptedKey: enc, keyHint: extractKeyHint(options.plaintextKey),
      dailyBudgetUsd: options.dailyBudgetUsd ?? null, monthlyBudgetUsd: options.monthlyBudgetUsd ?? null,
      dailyTokenLimit: null, monthlyTokenLimit: null, alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE', createdAt: new Date().toISOString(),
    };
    if (reg) {
      reg.vault.keysRepo.upsertKey(rec);
    } else {
      db = new MatrixDatabase(options.dbPath!); applyMigrations(db); new ApiKeysRepository(db).upsertKey(rec);
    }
    const msg = `Stored API key ${rec.id} [${rec.provider}] "${rec.label}" (${rec.keyHint}, ${rec.status})`;
    return { id: rec.id, provider: rec.provider, label: rec.label, keyHint: rec.keyHint, status: rec.status, output: dlp.scrub(msg).sanitizedText };
  } catch (err: unknown) {
    throw new Error(dlp.scrub(err instanceof Error ? err.message : String(err)).sanitizedText);
  } finally { enc?.fill(0); localEnclave?.destroy(); db?.close(); reg?.close(); }
}

/** Permanently revokes an API key and its discovered models from Global Vault or explicit `--db`. */
export function runMatrixKeysRemoveCommand(options: KeysRemoveCommandOptions): KeysRemoveCommandResult {
  const id = options.id.trim();
  if (!id) throw new Error('API key ID must be non-empty');
  const purge = (d: MatrixDatabase): boolean => d.transaction(() => {
    d.raw.prepare('DELETE FROM discovered_models WHERE api_key_id = ?').run(id);
    return Number(d.raw.prepare('DELETE FROM api_keys WHERE id = ?').run(id).changes ?? 0) > 0;
  });
  let deleted = false;
  if (useGlobal(options)) {
    const reg = new GlobalRegistryService({ globalDbPath: globalDbOf(options), masterPassphrase: options.masterPassphrase });
    try { deleted = purge(reg.vault.vaultDb); } finally { reg.close(); }
  } else {
    const db = new MatrixDatabase(options.dbPath!);
    try { applyMigrations(db); deleted = purge(db); } finally { db.close(); }
  }
  return { id, deleted, output: deleted ? `Removed API key ${id}` : `API key "${id}" not found` };
}

/** Dispatches `matrix keys <list|add|remove>` with `--stdin` and `--json` support. */
export async function runMatrixKeysCommand(args: string[], opts: KeysDispatchOptions = {}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const [sub, ...rest] = args;
  const json = Boolean(opts.json) || rest.includes('--json');
  const pos = rest.filter((a) => a !== '--json' && a !== '--stdin');
  if (sub === 'list') return { exitCode: 0, stdout: runMatrixKeysListCommand({ ...opts, projectPath: opts.cwd, json }).output, stderr: '' };
  if (sub === 'add') {
    const fromStdin = Boolean(opts.stdin) || rest.includes('--stdin');
    const [provider, label, inlineKey] = pos;
    if (!provider || !label || (!fromStdin && !inlineKey)) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix keys add <provider> <label> (<plaintextKey> | --stdin)' };
    if (!isValidProviderId(provider)) return { exitCode: 1, stdout: '', stderr: `Invalid provider "${provider}". Supported: ${SUPPORTED_PROVIDERS.join(', ')}` };
    try {
      const plaintextKey = fromStdin
        ? (typeof opts.stdin === 'string' ? opts.stdin.trim() : await readSecretFromStdin(typeof opts.stdin === 'object' ? opts.stdin : undefined))
        : inlineKey!;
      const res = runMatrixKeysAddCommand({ ...opts, provider, label, plaintextKey });
      return { exitCode: 0, stdout: json ? JSON.stringify(res, null, 2) : res.output, stderr: '' };
    } catch (e: unknown) { return { exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }; }
  }
  if (sub === 'remove' || sub === 'rm') {
    if (!pos[0]) return { exitCode: 1, stdout: '', stderr: 'Usage: matrix keys remove <id>' };
    const res = runMatrixKeysRemoveCommand({ ...opts, id: pos[0] });
    return { exitCode: res.deleted ? 0 : 1, stdout: res.deleted ? (json ? JSON.stringify(res, null, 2) : res.output) : '', stderr: res.deleted ? '' : res.output };
  }
  return { exitCode: 2, stdout: '', stderr: `Unknown keys subcommand "${sub ?? ''}". Expected "list", "add", or "remove".` };
}
