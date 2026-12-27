/**
 * @fileoverview Zero-trust API key vault, quota policy, DLP redaction, and
 * ephemeral loopback token contracts for Matrix (`packages/security-vault` & `packages/metering`).
 */

import type { ProviderId } from './provider.types.ts';

/** Operational lifecycle state of an API key in the Matrix vault. */
export type ApiKeyStatus = 'ACTIVE' | 'COOLDOWN' | 'QUOTA_EXHAUSTED' | 'AUTH_FAILED' | 'DISABLED';

/** Quota rules governing soft alerts and hard failover circuit breakers for an API key. */
export interface QuotaPolicy {
  /** Optional maximum daily spend in USD. */
  dailyBudgetUsd?: number | null;
  /** Optional maximum monthly spend in USD. */
  monthlyBudgetUsd?: number | null;
  /** Optional daily token cap. */
  dailyTokenLimit?: number | null;
  /** Optional monthly token cap. */
  monthlyTokenLimit?: number | null;
  /** Fraction (`0.0` to `1.0`) at which soft warning alerts trigger (default `0.80`). */
  alertThresholdPct: number;
  /** When true, hitting 100% quota blocks dispatch and triggers SmartRouter failover. */
  hardStopOnLimit: boolean;
}

/**
 * Metadata and encrypted ciphertext stored in `matrix.db` for a user API key.
 * Invariant: Plaintext keys are never persisted here or exposed to the UI/LLMs.
 */
export interface ApiKeyRecord extends QuotaPolicy {
  /** Unique key record identifier (e.g., `key_01J...`). */
  id: string;
  /** Associated LLM provider. */
  provider: ProviderId;
  /** User-chosen descriptive label (e.g., `Work Anthropic Tier-4`). */
  label: string;
  /** Ciphertext blob encrypted via AES-256-GCM / OS keychain wrapper. */
  encryptedKey: Uint8Array;
  /** Non-reversible 4-character suffix hint (e.g., `...9f2a`). */
  keyHint: string;
  /** Server-side credit cap synced from OpenRouter `/api/v1/auth/key`. */
  remoteCreditLimitUsd?: number | null;
  /** Remaining server-side credit synced from OpenRouter `/api/v1/auth/key`. */
  remoteCreditRemainingUsd?: number | null;
  /** Total external spend synced from OpenRouter `/api/v1/auth/key`. */
  remoteUsageUsd?: number | null;
  /** ISO-8601 timestamp of last remote telemetry reconciliation. */
  lastRemoteSyncAt?: string | null;
  /** Current circuit-breaker status. */
  status: ApiKeyStatus;
  /** True when the key is marked as a free-tier key (e.g. Google AI Studio free tier, OpenRouter `:free`). */
  isFreeTier?: boolean;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
}

/** Evaluation result produced before dispatching an LLM turn against a key. */
export interface QuotaStatusReport {
  /** Target key identifier. */
  apiKeyId: string;
  /** True when the turn is permitted to proceed. */
  allowed: boolean;
  /** True when daily/monthly consumption crossed `alertThresholdPct`. */
  softAlertTriggered: boolean;
  /** True when a hard cap or remote credit limit is exhausted. */
  hardLimitReached: boolean;
  /** Human-readable explanation when alerted or blocked. */
  reason?: string;
  /** Highest utilization ratio (`0.0` to `1.0+`) across configured caps. */
  maxUtilizationPct: number;
  /** Projected days until monthly USD budget exhaustion based on rolling average burn. */
  projectedRunwayDays?: number | null;
}

/** Result returned by the bidirectional DLP secret redaction firewall. */
export interface DlpRedactionResult {
  /** Sanitized text with all secret occurrences replaced by `[REDACTED_MATRIX_SECRET]`. */
  sanitizedText: string;
  /** Count of secret occurrences redacted from the payload. */
  redactedCount: number;
  /** Categories of rules that triggered (e.g., `registered-key-raw`, `pattern-sk-ant`). */
  matchedCategories: string[];
}

/** Short-lived, PID-bound loopback token issued for external CLIs via `127.0.0.1:11435`. */
export interface EphemeralTokenGrant {
  /** Ephemeral token prefixed with `mtx_ephem_`. */
  token: string;
  /** Associated terminal child process ID. */
  pid: number;
  /** Backing Matrix API key UUID (never exposed to the child process). */
  apiKeyId: string;
  /** Active conversation node ID for metering and provenance attribution. */
  conversationNodeId: string;
  /** ISO-8601 expiration timestamp. */
  expiresAt: string;
}
