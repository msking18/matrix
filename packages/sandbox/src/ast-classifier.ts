/**
 * @fileoverview Structural shell command classifier implementing ADR D11's fail-closed
 * AST-style command gate. Rejects obfuscated payloads, protected paths, and chained
 * commands from prefix auto-approval.
 */

import { isProtectedPathOrCommand } from '../../security-vault/src/index.ts';

/** Decision returned by `classifyShellCommand`. */
export type CommandDecision = 'AUTO_APPROVE' | 'REQUIRE_ELEVATION' | 'BLOCK';

/** Result of classifying a shell command against security and prefix policies. */
export interface CommandClassification {
  decision: CommandDecision;
  reason: string;
  matchedRule?: string;
}

const OBFUSCATION_RULES: ReadonlyArray<{ pattern: RegExp; rule: string; reason: string }> = [
  {
    pattern: /\b(?:Invoke-Expression|iex)\b/i,
    rule: 'obfuscation-invoke-expression',
    reason: 'Dynamic PowerShell evaluation (Invoke-Expression / iex) is blocked',
  },
  {
    pattern: /(?:^|\s)-(?:EncodedCommand|enc)(?=\s|$)/i,
    rule: 'obfuscation-encoded-command',
    reason: 'Encoded PowerShell command payloads (-EncodedCommand / -enc) are blocked',
  },
  {
    pattern: /\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*\s-(?:EncodedCommand|encoded|enc|ec|e)(?=\s|$)/i,
    rule: 'obfuscation-pwsh-encoded',
    reason: 'Encoded PowerShell command payloads (-e / -ec / -encoded / -EncodedCommand) are blocked',
  },
  {
    pattern: /(?:^|[;\s|&])eval(?:\s|\()/i,
    rule: 'obfuscation-eval',
    reason: 'Dynamic shell eval execution is blocked',
  },
  {
    pattern: /`/,
    rule: 'obfuscation-backtick',
    reason: 'Backtick command substitution or escaping is blocked',
  },
  {
    pattern: /\$\(/,
    rule: 'obfuscation-subshell',
    reason: 'Subshell command substitution $(...) is blocked',
  },
];

const BLOCKED_DESTRUCTIVE_RULES: ReadonlyArray<{ pattern: RegExp; rule: string; reason: string }> = [
  {
    pattern: /\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b/i,
    rule: 'destructive-sql-drop',
    reason: 'Destructive SQL DROP statement is blocked',
  },
  {
    pattern: /\brm\s+-[a-z]*[rf][a-z]*[rf][a-z]*\s+(?:\/(?:\s|\*|$)|~(?:\/|\s|$)|\*(?:\s|$))/i,
    rule: 'destructive-root-rm',
    reason: 'Recursive forced deletion of root, home, or wildcard root is blocked',
  },
];

const ELEVATED_DESTRUCTIVE_RULES: ReadonlyArray<{ pattern: RegExp; rule: string; reason: string }> = [
  {
    pattern: /\bgit\s+push\b(?=[\s\S]*\s(?:--force|-f)(?=\s|$))/i,
    rule: 'destructive-git-force-push',
    reason: 'Force pushing git history requires explicit user elevation',
  },
  {
    pattern: /\bgit\s+reset\b(?=[\s\S]*\s--hard(?=\s|$))/i,
    rule: 'destructive-git-hard-reset',
    reason: 'Hard git reset requires explicit user elevation',
  },
  {
    pattern: /\brm\b(?=[\s\S]*\s(?:-[a-z]*r[a-z]*|--recursive)(?=\s|$))(?=[\s\S]*\s(?:-[a-z]*f[a-z]*|--force)(?=\s|$))/i,
    rule: 'destructive-rm-rf',
    reason: 'Recursive forced file removal (rm -rf) requires explicit user elevation',
  },
  {
    pattern: /\bRemove-Item\b(?=.*\s-Recurse\b)(?=.*\s-Force\b)/i,
    rule: 'destructive-remove-item',
    reason: 'Recursive forced Remove-Item requires explicit user elevation',
  },
  {
    pattern: /\b(?:rmdir|rd)\b(?=[\s\S]*\s\/s(?=\s|$))(?=[\s\S]*\s\/q(?=\s|$))/i,
    rule: 'destructive-rmdir-sq',
    reason: 'Silent recursive rmdir/rd (/s /q) requires explicit user elevation',
  },
  {
    pattern: /\b(?:del|erase)\b(?=[\s\S]*\s\/s(?=\s|$))(?=[\s\S]*\s\/[qf](?=\s|$))/i,
    rule: 'destructive-del-sq',
    reason: 'Recursive forced del/erase (/s /q or /f) requires explicit user elevation',
  },
  {
    pattern: /\b(?:Format-Volume|Clear-Disk)\b/i,
    rule: 'destructive-disk-format',
    reason: 'Disk formatting or clearing cmdlets require explicit user elevation',
  },
  {
    pattern: /\bfind\b[\s\S]*\s-(?:exec|execdir|delete)(?=\s|$)/i,
    rule: 'destructive-find-exec',
    reason: 'find with -exec/-execdir/-delete requires explicit user elevation',
  },
  {
    pattern: /\bTRUNCATE\s+TABLE\b/i,
    rule: 'destructive-sql-truncate',
    reason: 'SQL TRUNCATE TABLE requires explicit user elevation',
  },
];

const CHAINING_TOKEN_PATTERN = /[;&|<>`\r\n\u2028\u2029\0]|\$\(/;

function matchesApprovedPrefix(command: string, approvedPrefixes: readonly string[]): string | null {
  for (const rawPrefix of approvedPrefixes) {
    const prefix = rawPrefix.trim();
    if (prefix.length === 0) continue;
    if (command === prefix || command.startsWith(`${prefix} `)) {
      return prefix;
    }
  }
  return null;
}

const SAFE_DOTENV_RE = /^\.env\.(example|sample|template)$/i;
const SECRET_FILE_BASENAME_RE = /^(?:\.env(?:\..+)?|.+\.(?:pem|key|p12|pfx)|client_secret.*\.json|.*service[-_]?account.*\.json|.*credentials.*\.json|secrets\.(?:json|ya?ml|toml)|\.(?:npmrc|pypirc|netrc)|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?)$/i;

function isSecretFileToken(rawToken: string): boolean {
  const cleaned = rawToken.replace(/^['"`(\[{<]+|['"`)\]}>,;]+$/g, '');
  if (!cleaned) return false;
  const parts = cleaned.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? '';
  if (!base || SAFE_DOTENV_RE.test(base)) return false;
  if (SECRET_FILE_BASENAME_RE.test(base)) return true;
  // Also catch inline references like open('.env') or Get-Content(.env.local)
  const embedded = cleaned.match(/(?:^|['"`(\\/=])(\.env(?:\.[A-Za-z0-9_.-]+)?|client_secret[^'"`\s)]*\.json|secrets\.(?:json|ya?ml|toml))(?:$|['"`)\s,;])/i);
  if (embedded?.[1] && !SAFE_DOTENV_RE.test(embedded[1])) return true;
  return false;
}

/**
 * Classifies a shell command into `AUTO_APPROVE`, `REQUIRE_ELEVATION`, or `BLOCK`.
 *
 * Evaluation order (fail-closed):
 * 1. Protected vault/credential paths (`isProtectedPathOrCommand`) -> `BLOCK`
 * 2. Shell obfuscation vectors (`iex`, `-EncodedCommand`, `eval`, backticks, `$(...)`) -> `BLOCK`
 * 3. Irrecoverable destructive commands (`DROP TABLE`, `rm -rf /`) -> `BLOCK`
 * 4. High-blast-radius destructive commands (`git push --force`, `rm -rf`, etc.) -> `REQUIRE_ELEVATION`
 * 5. Command chaining or redirection (`;`, `&&`, `||`, `|`, `\n`, `>`) -> `REQUIRE_ELEVATION`
 * 6. Exact boundary match against `approvedPrefixes` -> `AUTO_APPROVE`, else `REQUIRE_ELEVATION`
 */
export function classifyShellCommand(
  command: string,
  approvedPrefixes: readonly string[],
): CommandClassification {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { decision: 'BLOCK', reason: 'Empty shell command is blocked', matchedRule: 'empty-command' };
  }

  const protectedCheck = isProtectedPathOrCommand(trimmed);
  if (protectedCheck.blocked) {
    return {
      decision: 'BLOCK',
      reason: protectedCheck.reason ?? 'Command targets a protected path or credential store',
      matchedRule: 'protected-path-or-command',
    };
  }
  for (const token of trimmed.split(/\s+/)) {
    const tokenCheck = isProtectedPathOrCommand(token);
    if (tokenCheck.blocked) {
      return {
        decision: 'BLOCK',
        reason: tokenCheck.reason ?? 'Command targets a protected path or credential store',
        matchedRule: 'protected-path-or-command',
      };
    }
    if (isSecretFileToken(token)) {
      return {
        decision: 'BLOCK',
        reason: `Shell command cannot access protected secret/env file: ${token}`,
        matchedRule: 'secret-file-access',
      };
    }
  }

  for (const entry of OBFUSCATION_RULES) {
    if (entry.pattern.test(trimmed)) {
      return { decision: 'BLOCK', reason: entry.reason, matchedRule: entry.rule };
    }
  }

  for (const entry of BLOCKED_DESTRUCTIVE_RULES) {
    if (entry.pattern.test(trimmed)) {
      return { decision: 'BLOCK', reason: entry.reason, matchedRule: entry.rule };
    }
  }

  for (const entry of ELEVATED_DESTRUCTIVE_RULES) {
    if (entry.pattern.test(trimmed)) {
      return { decision: 'REQUIRE_ELEVATION', reason: entry.reason, matchedRule: entry.rule };
    }
  }

  if (CHAINING_TOKEN_PATTERN.test(trimmed)) {
    return {
      decision: 'REQUIRE_ELEVATION',
      reason: 'Chained or redirected shell commands cannot use prefix auto-approval',
      matchedRule: 'command-chaining-disables-prefix',
    };
  }

  const matchedPrefix = matchesApprovedPrefix(trimmed, approvedPrefixes);
  if (matchedPrefix !== null) {
    return {
      decision: 'AUTO_APPROVE',
      reason: `Matched approved command prefix "${matchedPrefix}"`,
      matchedRule: matchedPrefix,
    };
  }

  return {
    decision: 'REQUIRE_ELEVATION',
    reason: 'Command did not match any approved non-destructive prefix',
  };
}
