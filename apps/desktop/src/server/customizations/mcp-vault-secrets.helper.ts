/**
 * @fileoverview Vault `${vault:KEY_NAME}` reference parsing, plaintext secret guard on
 * `mcp.json` writes, scope/trust/allowlist-gated resolution, and legacy plaintext migration.
 */
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import type { GlobalVaultSecretsStore } from '../registry/global-vault-secrets.ts';
import { readConfigFile, writeConfigFile, type McpRegistryScope, type StoredMcpEntry } from './mcp-registry.helper.ts';

export const VAULT_REF_RE = /\$\{vault:([A-Za-z0-9_.-]{1,64})\}/g;

const SECRET_ENV_KEY_RE = /(?:token|secret|key|pass(?:word|wd)?|auth|credential|bearer|pat)$/i;
const SECRET_ENV_COMPOUND_RE = /(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)/i;
const SECRET_HDR_KEY_RE = /(?:authorization|x-api-key|api-key|token|secret|cookie)/i;
const SECRET_VAL_RE = /^(?:ghp_|gho_|ghu_|ghs_|github_pat_|sk-[a-zA-Z0-9]|xox[baprs]-|AIza[0-9A-Za-z_-]|AKIA[0-9A-Z]{16}|Bearer\s+\S+|Basic\s+\S+)/i;
const AUTH_PREFIX_ONLY_RE = /^(?:(?:Bearer|Basic|Token)\s*)?$/i;

export interface PlaintextSecretFinding { location: 'env' | 'headers'; key: string; reason: string; }
export interface VaultRefServerInput { serverId: string; scope?: McpRegistryScope; env?: Record<string, string>; headers?: Record<string, string>; }
export interface ResolveVaultRefsInput {
  server: VaultRefServerInput; scope?: McpRegistryScope; workspaceDir?: string;
  vaultSecrets?: GlobalVaultSecretsStore; dlpFirewall?: DlpSecretFirewall;
}
export interface VaultMigratableRegistry {
  getScopePaths(): Array<{ scope: McpRegistryScope; filePath: string }>;
  invalidateCache(): void;
}

/** Extracts unique Vault key names referenced via `${vault:KEY_NAME}` in `input`. */
export function extractVaultRefs(input: string): string[] {
  const keys: string[] = [];
  for (const m of input.matchAll(VAULT_REF_RE)) if (m[1]) keys.push(m[1]);
  return Array.from(new Set(keys));
}

function hasOnlyVaultRefs(val: string): boolean {
  const refs = extractVaultRefs(val);
  if (refs.length === 0) return false;
  return AUTH_PREFIX_ONLY_RE.test(val.replace(VAULT_REF_RE, '').trim());
}

/** Detects literal plaintext secrets in `env` or `headers` while allowing `${vault:KEY_NAME}` and benign vars. */
export function detectPlaintextSecretsInConfig(cfg: { env?: Record<string, string>; headers?: Record<string, string> }): PlaintextSecretFinding[] {
  const findings: PlaintextSecretFinding[] = [];
  const sections: Array<['env' | 'headers', Record<string, string> | undefined, (k: string) => boolean]> = [
    ['env', cfg.env, (k) => SECRET_ENV_KEY_RE.test(k) || SECRET_ENV_COMPOUND_RE.test(k)],
    ['headers', cfg.headers, (k) => SECRET_HDR_KEY_RE.test(k)],
  ];
  for (const [location, map, isKeySecret] of sections) {
    for (const [k, raw] of Object.entries(map ?? {})) {
      const val = typeof raw === 'string' ? raw.trim() : '';
      if (!val || hasOnlyVaultRefs(val)) continue;
      if (isKeySecret(k) || SECRET_VAL_RE.test(val)) {
        findings.push({ location, key: k, reason: `Plaintext secret in ${location}.${k}; use \${vault:KEY_NAME}.` });
      }
    }
  }
  return findings;
}

/** Throws if `env` or `headers` contains plaintext secrets instead of `${vault:...}` references. */
export function assertNoPlaintextSecrets(cfg: { env?: Record<string, string>; headers?: Record<string, string> }): void {
  const findings = detectPlaintextSecretsInConfig(cfg);
  if (findings.length > 0) throw new Error(findings.map((f) => f.reason).join(' '));
}

function collectMapRefs(map?: Record<string, string>): string[] {
  const out: string[] = [];
  for (const v of Object.values(map ?? {})) if (typeof v === 'string') out.push(...extractVaultRefs(v));
  return out;
}

function substituteMap(map: Record<string, string> | undefined, resolved: ReadonlyMap<string, string>): Record<string, string> | undefined {
  if (!map) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    out[k] = typeof v === 'string' ? v.replace(VAULT_REF_RE, (_, key: string) => resolved.get(key) ?? '') : v;
  }
  return out;
}

/** Resolves `${vault:KEY_NAME}` references at runtime, failing closed for untrusted or unallowlisted workspaces. */
export async function resolveVaultRefsForServer(input: ResolveVaultRefsInput): Promise<{ env?: Record<string, string>; headers?: Record<string, string>; resolvedKeys: string[] }> {
  const { server, vaultSecrets, dlpFirewall } = input;
  const refs = Array.from(new Set([...collectMapRefs(server.env), ...collectMapRefs(server.headers)]));
  if (refs.length === 0) {
    return { env: server.env ? { ...server.env } : undefined, headers: server.headers ? { ...server.headers } : undefined, resolvedKeys: [] };
  }
  if (!vaultSecrets) throw new Error(`Vault secret store unavailable to resolve \${vault:...} references for MCP server "${server.serverId}".`);
  const effectiveScope = input.scope ?? server.scope ?? 'global';
  if (effectiveScope === 'workspace') {
    const ws = input.workspaceDir?.trim() || '';
    if (!ws || !vaultSecrets.isWorkspaceTrusted(ws)) {
      throw new Error(`Workspace "${ws || '(none)'}" is not trusted to resolve Vault secrets for MCP server "${server.serverId}".`);
    }
    const allowed = new Set(vaultSecrets.listWorkspaceVaultAllowlist(ws));
    for (const key of refs) {
      if (!allowed.has(key)) throw new Error(`Vault secret "${key}" is not in the workspace Vault allowlist for MCP server "${server.serverId}".`);
    }
  }
  const resolved = new Map<string, string>();
  for (const key of refs) {
    const val = await vaultSecrets.getSecret(key);
    if (val === null) throw new Error(`Vault secret "${key}" is not configured in Vault.`);
    dlpFirewall?.registerSecret(`vault-secret:${key}`, val);
    resolved.set(key, val);
  }
  return { env: substituteMap(server.env, resolved), headers: substituteMap(server.headers, resolved), resolvedKeys: refs };
}

async function allocateVaultKey(baseName: string, serverId: string, secretVal: string, vaultSecrets: GlobalVaultSecretsStore): Promise<string> {
  const cleanKey = baseName.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'MCP_SECRET';
  const scoped = `${serverId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 24)}_${cleanKey}`.slice(0, 64);
  const candidates = [cleanKey, scoped, ...Array.from({ length: 98 }, (_, i) => `${scoped.slice(0, 60)}_${i + 2}`)];
  for (const cand of candidates) {
    const existing = await vaultSecrets.getSecret(cand);
    if (existing === null || existing === secretVal) return cand;
  }
  throw new Error(`Unable to allocate unique Vault key for "${baseName}".`);
}

/** Seals detected plaintext `env`/`headers` secrets into Vault and returns `${vault:KEY}` replacements. */
export async function sealInlineSecretsInEntry(input: {
  serverId: string; env?: Record<string, string>; headers?: Record<string, string>;
  vaultSecrets: GlobalVaultSecretsStore; dlpFirewall?: DlpSecretFirewall;
}): Promise<{ env?: Record<string, string>; headers?: Record<string, string>; sealedKeys: string[] }> {
  const findings = detectPlaintextSecretsInConfig({ env: input.env, headers: input.headers });
  if (findings.length === 0) return { env: input.env, headers: input.headers, sealedKeys: [] };
  const nextEnv = input.env ? { ...input.env } : undefined, nextHeaders = input.headers ? { ...input.headers } : undefined;
  const sealedKeys = new Set<string>();
  for (const f of findings) {
    const map = f.location === 'env' ? nextEnv : nextHeaders, raw = map?.[f.key]?.trim();
    if (!map || !raw) continue;
    const scheme = f.location === 'headers' ? raw.match(/^(Bearer|Basic|Token)\s+(.+)$/i) : null;
    const secretVal = scheme ? scheme[2]!.trim() : raw;
    const keyName = await allocateVaultKey(f.key.toUpperCase(), input.serverId, secretVal, input.vaultSecrets);
    input.vaultSecrets.setSecret(keyName, secretVal);
    input.dlpFirewall?.registerSecret(`vault-secret:${keyName}`, secretVal);
    map[f.key] = scheme ? `${scheme[1]} \${vault:${keyName}}` : `\${vault:${keyName}}`;
    sealedKeys.add(keyName);
  }
  return { env: nextEnv, headers: nextHeaders, sealedKeys: [...sealedKeys] };
}

/** Lists any MCP server configs on disk containing legacy plaintext secrets. */
export function findPlaintextSecretsInRegistry(registry: VaultMigratableRegistry): Array<{ serverId: string; scope: McpRegistryScope; keys: string[] }> {
  const out: Array<{ serverId: string; scope: McpRegistryScope; keys: string[] }> = [];
  for (const { scope, filePath } of registry.getScopePaths()) {
    for (const [serverId, entry] of Object.entries(readConfigFile(filePath))) {
      const findings = detectPlaintextSecretsInConfig({ env: entry?.env, headers: entry?.headers });
      if (findings.length > 0) out.push({ serverId, scope, keys: findings.map((f) => `${f.location}.${f.key}`) });
    }
  }
  return out;
}

/** Returns `true` when any configured `mcp.json` contains unmigrated plaintext secrets. */
export const hasPlaintextSecrets = (registry: VaultMigratableRegistry): boolean => findPlaintextSecretsInRegistry(registry).length > 0;

/** Migrates plaintext `env`/`headers` entries in `mcp.json` into Vault and rewrites them as `${vault:KEY_NAME}`. */
export async function migratePlaintextSecretsToVault(input: {
  registry: VaultMigratableRegistry; vaultSecrets: GlobalVaultSecretsStore; dlpFirewall?: DlpSecretFirewall;
}): Promise<{ migratedCount: number; migratedServers: string[]; migratedKeys: string[] }> {
  const migratedServers: string[] = [], migratedKeys = new Set<string>();
  for (const { filePath } of input.registry.getScopePaths()) {
    const entries = readConfigFile(filePath);
    let dirty = false;
    for (const [serverId, entry] of Object.entries(entries)) {
      if (!entry || detectPlaintextSecretsInConfig({ env: entry.env, headers: entry.headers }).length === 0) continue;
      const sealed = await sealInlineSecretsInEntry({
        serverId, env: entry.env, headers: entry.headers, vaultSecrets: input.vaultSecrets, dlpFirewall: input.dlpFirewall,
      });
      entries[serverId] = { ...entry, ...(sealed.env ? { env: sealed.env } : {}), ...(sealed.headers ? { headers: sealed.headers } : {}) } as StoredMcpEntry;
      migratedServers.push(serverId);
      for (const k of sealed.sealedKeys) migratedKeys.add(k);
      dirty = true;
    }
    if (dirty) writeConfigFile(filePath, entries);
  }
  if (migratedServers.length > 0) input.registry.invalidateCache();
  return { migratedCount: migratedServers.length, migratedServers, migratedKeys: [...migratedKeys] };
}

/** Seals inline secrets for selected import candidates into Vault before writing `mcp.json`. */
export async function sealImportCandidateSecrets<T extends { serverId: string; selected?: boolean; env?: Record<string, string>; headers?: Record<string, string> }>(
  candidates: readonly T[],
  opts: { selectedIds?: readonly string[]; vaultSecrets: GlobalVaultSecretsStore; dlpFirewall?: DlpSecretFirewall },
): Promise<T[]> {
  const sel = opts.selectedIds ? new Set(opts.selectedIds) : null;
  return Promise.all(candidates.map(async (c) => {
    if (!(sel ? sel.has(c.serverId) : c.selected !== false)) return c;
    const s = await sealInlineSecretsInEntry({ serverId: c.serverId, env: c.env, headers: c.headers, vaultSecrets: opts.vaultSecrets, dlpFirewall: opts.dlpFirewall });
    return s.sealedKeys.length > 0 ? { ...c, ...(s.env ? { env: s.env } : {}), ...(s.headers ? { headers: s.headers } : {}) } : c;
  }));
}
