/**
 * @fileoverview Child process environment sanitizer and `.env` file masking utilities (Layer 3).
 *
 * Security invariants:
 * - Child processes and agent shells never inherit host cloud API keys or tokens.
 * - `.env` previews sent to models or UI redact secret values fail-closed while preserving
 *   safe non-secret runtime scalars (e.g., `PORT=3000`, `NODE_ENV=development`).
 */

const SAFE_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'NODE_ENV',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'MATRIX_SESSION_NODE_ID',
]);

const EXPLICIT_BLOCKED_VARS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'TOGETHER_API_KEY',
  'CEREBRAS_API_KEY',
  'CLAUDE_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'DATABASE_URL',
  'GH_PAT',
  'MATRIX_DAEMON_TOKEN',
  'MATRIX_SESSION_TOKEN',
  'MATRIX_API_TOKEN',
  'MATRIX_CONTROL_PLANE_TOKEN',
  'MATRIX_VAULT_PASSPHRASE',
]);

const SENSITIVE_VAR_PATTERN =
  /(KEY|SECRET|TOKEN|PASS|PWD|CREDENTIAL|AUTH|PRIVATE|DSN|URI|URL|WEBHOOK|BEARER|COOKIE|_PAT$)/i;

const DOTENV_SENSITIVE_KEY_PATTERN =
  /(KEY|SECRET|TOKEN|PASS|PWD|CREDENTIAL|AUTH|PRIVATE|DSN|URI|URL|DATABASE|POSTGRES|REDIS|MONGO|SIGNING)/i;

const SAFE_SCALAR_VALUE_PATTERN =
  /^(-?\d+(\.\d+)?|true|false|development|production|staging|test|local|debug|info|warn|error|localhost|127\.0\.0\.1|0\.0\.0\.0)$/i;

const SECRET_VALUE_HINT_PATTERN =
  /(AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9]{10,}|xai-[A-Za-z0-9_-]{10,}|csk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|:\/\/[^/\s]+:[^@\s]+@)/;

/**
 * Returns a fresh process environment object with all sensitive cloud, LLM, and token
 * variables stripped unless explicitly allowlisted as safe OS/Matrix runtime metadata.
 *
 * @param sourceEnv Source environment map (typically `process.env`).
 * @returns Sanitized string-only environment map safe to pass to `child_process.spawn`.
 */
export function createCleanProcessEnv(
  sourceEnv: Record<string, string | undefined>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upperKey = key.toUpperCase();
    if (SAFE_ENV_ALLOWLIST.has(upperKey)) {
      cleaned[key] = value;
      continue;
    }
    if (
      EXPLICIT_BLOCKED_VARS.has(upperKey) ||
      SENSITIVE_VAR_PATTERN.test(key) ||
      SECRET_VALUE_HINT_PATTERN.test(value)
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

function unquoteEnvValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function closesQuoteOnLine(text: string, quote: '"' | "'", startIdx: number): boolean {
  for (let i = startIdx; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === quote) return true;
  }
  return false;
}

/**
 * Masks secret values inside `.env` text before exposing file contents to an LLM or UI,
 * preserving comments, blank lines, and safe non-secret scalar settings (e.g., `PORT=3000`).
 *
 * @param rawEnvText Raw `.env` file contents.
 * @returns Masked `.env` text with secrets replaced by `<REDACTED_SECRET_LEN_N>`.
 */
export function maskDotEnvContent(rawEnvText: string): string {
  const lineEnding = rawEnvText.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawEnvText.split(/\r?\n/);
  let activeQuote: '"' | "'" | null = null;

  const masked = lines.map((line) => {
    if (activeQuote !== null) {
      if (closesQuoteOnLine(line, activeQuote, 0)) activeQuote = null;
      return '<REDACTED_MULTILINE_CONTINUATION>';
    }

    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      return line;
    }

    const match = /^(\s*(?:export\s+)?)([A-Za-z0-9_.-]+)\s*=(.*)$/.exec(line);
    if (!match) {
      return line;
    }

    const [, prefix, key, rawVal] = match;
    const trimmedVal = rawVal.trim();
    const firstChar = trimmedVal[0];
    if ((firstChar === '"' || firstChar === "'") && !closesQuoteOnLine(trimmedVal, firstChar, 1)) {
      activeQuote = firstChar;
      return `${prefix}${key}=<REDACTED_SECRET_LEN_${trimmedVal.slice(1).length}>`;
    }

    const unquoted = unquoteEnvValue(rawVal);
    if (unquoted.length === 0) {
      return line;
    }

    const isSafeConfig =
      !DOTENV_SENSITIVE_KEY_PATTERN.test(key) &&
      !SECRET_VALUE_HINT_PATTERN.test(unquoted) &&
      SAFE_SCALAR_VALUE_PATTERN.test(unquoted);

    if (isSafeConfig) {
      return line;
    }

    return `${prefix}${key}=<REDACTED_SECRET_LEN_${unquoted.length}>`;
  });

  return masked.join(lineEnding);
}
