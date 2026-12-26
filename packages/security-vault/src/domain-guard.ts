/**
 * @fileoverview Domain-pinned HTTP signing, PID-bound loopback token management,
 * and protected path/command guarding (Layer 4 & Layer 6).
 *
 * Security invariants:
 * - Decrypted keys may only be attached to requests targeting strict provider-pinned hostnames
 *   over HTTPS (or loopback HTTP/HTTPS for local runtimes), preventing SSRF key exfiltration.
 * - Loopback proxy tokens reject browser-originated headers (`Origin`, `Referer`, `Sec-Fetch-*`)
 *   and non-loopback `Host` headers to prevent DNS rebinding and CSRF.
 * - Credential stores, vault DB files, `.git/hooks`, and process memory paths are blocked.
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { EphemeralTokenGrant, ProviderId } from '../../shared-types/src/index.ts';
import type { VaultEnclave } from './vault-enclave.ts';

/** Strict official hostname allowlist per supported LLM provider or local runtime. */
export const PROVIDER_ALLOWED_HOSTNAMES: Readonly<Record<ProviderId, readonly string[]>> = {
  gemini: ['generativelanguage.googleapis.com'],
  anthropic: ['api.anthropic.com'],
  openai: ['api.openai.com'],
  openrouter: ['openrouter.ai'],
  groq: ['api.groq.com'],
  deepseek: ['api.deepseek.com'],
  xai: ['api.x.ai'],
  mistral: ['api.mistral.ai'],
  together: ['api.together.xyz'],
  cerebras: ['api.cerebras.ai'],
  ollama: ['127.0.0.1', 'localhost'],
  'lm-studio': ['127.0.0.1', 'localhost'],
  'llama-cpp': ['127.0.0.1', 'localhost'],
  vllm: ['127.0.0.1', 'localhost'],
};

const LOCAL_PROVIDERS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const RESERVED_AUTH_HEADERS = new Set(['authorization', 'x-api-key', 'x-goog-api-key']);
const LOOPBACK_HOST_REGEX = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;
const DEFAULT_TOKEN_TTL_MS = 5 * 60 * 1000;

const PROTECTED_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(^|[/\\])matrix\.db(-wal|-shm)?($|[\s"'/\\])/i, reason: 'Access to encrypted Matrix vault database is forbidden' },
  { pattern: /(^|[/\\])global(?:-pre-vault-v2[^/\\\s'"]*)?\.db(?:-wal|-shm)?($|[\s"'/\\])/i, reason: 'Access to Matrix global vault database is forbidden' },
  { pattern: /(^|[/\\])(?:\.vault-key\.lock|vault\.key(?:\.dpapi)?)($|[\s"'/\\])/i, reason: 'Access to Matrix vault master key file is forbidden' },
  { pattern: /(^|[/\\])userdata([/\\]|$)/i, reason: 'Access to Electron userData vault directory is forbidden' },
  { pattern: /(^|[/\\])\.matrix(?![/\\](?:rules|skills|macros|automations|plugins|scratch|temp[/\\]quick-chat)(?:[/\\]|$))([/\\]|$)/i, reason: 'Access to internal .matrix runtime directory is forbidden' },
  { pattern: /(^|[/\\])app\.asar([/\\]|$)/i, reason: 'Access to packaged Matrix application bundle is forbidden' },
  { pattern: /(^|[/\\])\.git[/\\](hooks|config)([/\\]|$)/i, reason: 'Modification or inspection of .git/hooks or .git/config is forbidden' },
  { pattern: /(^|[~/\\])\.(ssh|aws)([/\\]|$)/i, reason: 'Access to user SSH or AWS credential directories is forbidden' },
  { pattern: /\.config[/\\]gcloud([/\\]|$)/i, reason: 'Access to gcloud credential directory is forbidden' },
  { pattern: /\/proc\/[^/\s]+\/(mem|environ)\b/i, reason: 'Reading process memory or environment via /proc is forbidden' },
  { pattern: /\b(cmdkey|vaultcmd|get-credential|secret-tool)\b/i, reason: 'OS credential manager CLI access is forbidden' },
  { pattern: /\bsecurity\s+find-generic-password\b/i, reason: 'macOS Keychain credential extraction is forbidden' },
  { pattern: /\bProtectedData\]?(?:::|\.)Unprotect\b/i, reason: 'Windows DPAPI secret decryption via ProtectedData::Unprotect is forbidden' },
];

/**
 * Domain-pinned HTTP header signer that only unseals an encrypted API key inside
 * `VaultEnclave` after validating the target URL against `PROVIDER_ALLOWED_HOSTNAMES`.
 */
export class VaultHttpSigner {
  /**
   * Validates that `targetUrl` uses an allowed protocol and matches the pinned hostname
   * allowlist for `provider`, throwing immediately on any SSRF or redirect mismatch.
   */
  assertAllowedTargetUrl(provider: ProviderId, targetUrl: string): URL {
    const parsed = new URL(targetUrl);
    if (parsed.username || parsed.password) {
      throw new Error('Target URL must not contain embedded credentials');
    }

    const hostname = parsed.hostname.toLowerCase();
    if (!PROVIDER_ALLOWED_HOSTNAMES[provider].includes(hostname)) {
      throw new Error(`Blocked outbound request to unpinned host "${hostname}" for provider "${provider}"`);
    }

    const isLocal = LOCAL_PROVIDERS.has(provider);
    if (isLocal ? parsed.protocol !== 'http:' && parsed.protocol !== 'https:' : parsed.protocol !== 'https:') {
      throw new Error(`Protocol "${parsed.protocol}" is not permitted for provider "${provider}"`);
    }
    return parsed;
  }

  /**
   * Verifies `targetUrl` against the provider allowlist, ephemerally decrypts the API key,
   * and returns sanitized HTTP headers containing the provider-specific auth credential.
   */
  async buildSignedHeaders(
    provider: ProviderId,
    targetUrl: string,
    encryptedKey: Uint8Array,
    enclave: VaultEnclave,
    extraHeaders: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    this.assertAllowedTargetUrl(provider, targetUrl);

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (!RESERVED_AUTH_HEADERS.has(key.toLowerCase())) headers[key] = value;
    }

    return enclave.withEphemeralSecret(encryptedKey, (secretBuf) => {
      const apiKey = secretBuf.toString('utf8');
      if (provider === 'gemini') headers['x-goog-api-key'] = apiKey;
      else if (provider === 'anthropic') headers['x-api-key'] = apiKey;
      else headers['Authorization'] = `Bearer ${apiKey}`;
      return headers;
    });
  }
}

/**
 * Issues and validates short-lived, PID-bound `mtx_ephem_*` tokens for external
 * CLI passthrough requests hitting the local loopback proxy (`127.0.0.1:11435`).
 */
export class EphemeralTokenManager {
  private readonly grants = new Map<string, EphemeralTokenGrant>();

  /** Issues a new ephemeral loopback token bound to a spawned child `pid` and node ID. */
  issueToken(params: {
    pid: number;
    apiKeyId: string;
    conversationNodeId: string;
    ttlMs?: number;
  }): EphemeralTokenGrant {
    const ttlMs = params.ttlMs ?? DEFAULT_TOKEN_TTL_MS;
    if (!Number.isInteger(params.pid) || params.pid <= 0) {
      throw new Error('EphemeralTokenManager requires a valid positive integer PID');
    }
    if (ttlMs <= 0) throw new Error('Ephemeral token TTL must be positive');

    const grant: EphemeralTokenGrant = {
      token: `mtx_ephem_${randomBytes(24).toString('hex')}`,
      pid: params.pid,
      apiKeyId: params.apiKeyId,
      conversationNodeId: params.conversationNodeId,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    };
    this.grants.set(grant.token, grant);
    return grant;
  }

  /**
   * Validates an incoming loopback proxy request, rejecting browser headers
   * (`Origin`, `Referer`, `Sec-Fetch-*`), non-loopback `Host` headers, and expired/unknown tokens.
   */
  validateLoopbackRequest(
    headers: Record<string, string | string[] | undefined>,
    token: string,
  ): EphemeralTokenGrant {
    const normalized = new Map<string, string | string[]>();
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined) normalized.set(key.toLowerCase(), value);
    }

    for (const key of normalized.keys()) {
      if (key === 'origin' || key === 'referer' || key.startsWith('sec-fetch-')) {
        throw new Error(`Rejected loopback request containing forbidden browser header "${key}"`);
      }
    }

    const rawHost = normalized.get('host');
    if (Array.isArray(rawHost)) {
      throw new Error('Rejected duplicate Host header');
    }
    if (!rawHost || !LOOPBACK_HOST_REGEX.test(rawHost.trim())) {
      throw new Error(`Rejected loopback request with invalid Host header: "${String(rawHost ?? '')}"`);
    }

    const grant = this.grants.get(token);
    if (!grant) throw new Error('Invalid or revoked ephemeral token');
    if (Date.parse(grant.expiresAt) <= Date.now()) {
      this.grants.delete(token);
      throw new Error('Ephemeral token expired');
    }
    return grant;
  }

  /** Revokes all active ephemeral tokens associated with an exited child `pid`. */
  revokeByPid(pid: number): number {
    let removed = 0;
    for (const [token, grant] of this.grants.entries()) {
      if (grant.pid === pid) {
        this.grants.delete(token);
        removed++;
      }
    }
    return removed;
  }
}

/**
 * Evaluates whether a filesystem path or shell command targets a protected credential
 * store, vault database, `.git/hooks`, or process memory inspection vector.
 */
export function isProtectedPathOrCommand(target: string): { blocked: boolean; reason?: string } {
  for (const rule of PROTECTED_RULES) {
    if (rule.pattern.test(target)) return { blocked: true, reason: rule.reason };
  }
  const bundleDir = process.env.MATRIX_APP_BUNDLE_DIR?.trim()
    || (typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === 'string'
      && existsSync(join((process as NodeJS.Process & { resourcesPath: string }).resourcesPath, 'app.asar'))
      ? (process as NodeJS.Process & { resourcesPath: string }).resourcesPath
      : '');
  if (bundleDir) {
    const absTarget = resolve(target);
    const absBundle = resolve(bundleDir);
    const rel = relative(absBundle, absTarget);
    if (!rel || (!rel.startsWith('..') && !isAbsolute(rel))) {
      return { blocked: true, reason: 'Access to packaged Matrix application bundle is forbidden' };
    }
  }
  return { blocked: false };
}
