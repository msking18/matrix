/**
 * @fileoverview Atomic JSON persistence for per-chat Context Ledgers stored under
 * `.matrix/ledgers/` (project) or `<dirname(globalDbPath)>/ledgers/` (Quick Chat)
 * so the `.matrix` domain guard prevents direct agent reads/writes.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createEmptyLedger, type ChatContextLedger } from './ledger-schema.ts';

export interface LedgerStoreLocation {
  mode: 'project' | 'quick_chat';
  workspaceDir?: string;
  globalDbPath?: string;
  scopeKey: string;
}

/** Resolves the protected ledger directory (inside `.matrix/` so agents cannot tamper with it). */
export function resolveLedgerDir(loc: Pick<LedgerStoreLocation, 'mode' | 'workspaceDir' | 'globalDbPath'>): string | null {
  if (loc.mode === 'project') {
    if (!loc.workspaceDir) return null;
    return join(loc.workspaceDir, '.matrix', 'ledgers');
  }
  if (!loc.globalDbPath) return null;
  return join(dirname(loc.globalDbPath), 'ledgers');
}

/** Deterministic, filesystem-safe filename derived from `scopeKey`. */
export function resolveLedgerFilePath(loc: LedgerStoreLocation): string | null {
  const dir = resolveLedgerDir(loc);
  if (!dir) return null;
  const hash = createHash('sha256').update(loc.scopeKey).digest('hex').slice(0, 24);
  const slug = loc.scopeKey.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'chat';
  return join(dir, `${slug}-${hash}.json`);
}

/** Loads a persisted ledger, checking legacy `impromptu:<id>` filename before returning empty. */
export function loadChatLedger(loc: LedgerStoreLocation): ChatContextLedger {
  let filePath = resolveLedgerFilePath(loc);
  // DEV_COMPAT(MX-141): drop legacy impromptu:<id> ledger lookup before v1.0.0 release
  if ((!filePath || !existsSync(filePath)) && loc.mode === 'quick_chat' && loc.scopeKey.startsWith('quick_chat:')) {
    const legacyLoc = { ...loc, scopeKey: `impromptu:${loc.scopeKey.slice(11)}` };
    const legacyPath = resolveLedgerFilePath(legacyLoc);
    if (legacyPath && existsSync(legacyPath)) filePath = legacyPath;
  }
  if (!filePath || !existsSync(filePath)) return createEmptyLedger(loc.scopeKey);
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ChatContextLedger>;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.segments) && Array.isArray(parsed.pinned)) {
      return {
        version: 1,
        scopeKey: typeof parsed.scopeKey === 'string' ? parsed.scopeKey : loc.scopeKey,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        lastTurnIndex: typeof parsed.lastTurnIndex === 'number' ? parsed.lastTurnIndex : -1,
        ...(parsed.lastExecutedModel ? { lastExecutedModel: parsed.lastExecutedModel } : {}),
        currentTask: typeof parsed.currentTask === 'string' ? parsed.currentTask : '',
        pinned: parsed.pinned,
        inherited: Array.isArray(parsed.inherited) ? parsed.inherited : [],
        openTodos: Array.isArray(parsed.openTodos) ? parsed.openTodos : [],
        failedApproaches: Array.isArray(parsed.failedApproaches) ? parsed.failedApproaches : [],
        segments: parsed.segments,
      };
    }
  } catch { /* fall through to empty ledger */ }
  return createEmptyLedger(loc.scopeKey);
}

/** Atomically writes a ledger via `.tmp` + `renameSync`. Returns the written file path or `null`. */
export function saveChatLedger(loc: LedgerStoreLocation, ledger: ChatContextLedger): string | null {
  const filePath = resolveLedgerFilePath(loc);
  if (!filePath) return null;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(ledger, null, 2), 'utf8');
  renameSync(tmpPath, filePath);
  return filePath;
}
