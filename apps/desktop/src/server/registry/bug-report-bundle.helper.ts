/**
 * @fileoverview Builds DLP-scrubbed Markdown diagnostic bundles and pre-filled
 * GitHub Issue Form URLs for in-app bug reporting.
 */
import { arch, homedir, platform, release } from 'node:os';
import type { DlpSecretFirewall } from '../../../../../packages/security-vault/src/index.ts';
import { MATRIX_APP_ID, MATRIX_VERSION } from '../../../../../packages/shared-types/src/index.ts';
import type { MatrixSettings } from './matrix-settings.helper.ts';

const GITHUB_BUG_ISSUE_BASE = 'https://github.com/msking18/matrix/issues/new';
const MAX_ISSUE_URL_LENGTH = 7200;

/** Optional user-supplied context for generating a bug report bundle. */
export interface BugReportBundleInput {
  title?: string;
  description?: string;
  recentError?: string;
}

/** Sanitized diagnostic bundle and GitHub Issue URL safe to copy or open. */
export interface BugReportBundleResult {
  markdown: string;
  redactedCount: number;
  matchedCategories: string[];
  issueUrl: string;
  fileName: string;
}

/** Dependencies required to assemble a diagnostic bug report bundle. */
export interface BugReportBundleDeps {
  dlpFirewall: DlpSecretFirewall;
  settings: Pick<
    MatrixSettings,
    'sandboxMode' | 'uiTheme' | 'memoryBackend' | 'updateCheckEnabled' | 'localProxyEnabled' | 'daemonProxyEnabled'
  >;
  vaultBackend?: string;
  providers: string[];
  enabledModelCount: number;
  sandboxTier: string;
  recentErrors?: string[];
}

function anonymizeHomeDir(text: string): string {
  const home = homedir();
  if (!home) return text;
  const variants = new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')]);
  let result = text;
  for (const variant of variants) {
    if (!variant) continue;
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(escaped, process.platform === 'win32' ? 'gi' : 'g'), '~');
  }
  return result;
}

/**
 * Generates a DLP-scrubbed Markdown diagnostic bundle (zero secrets, zero key hints,
 * anonymized home directory) and a length-bounded GitHub Issue Form URL.
 */
export function buildBugReportBundle(
  deps: BugReportBundleDeps,
  input: BugReportBundleInput = {},
): BugReportBundleResult {
  const osSummary = `${platform()} ${release()} (${arch()})`;
  const providers = [...new Set(deps.providers.map((p) => p.trim()).filter(Boolean))].sort();
  const errors = [
    ...(input.recentError?.trim() ? [input.recentError.trim()] : []),
    ...(deps.recentErrors ?? []).map((e) => e.trim()).filter(Boolean),
  ].slice(0, 10);

  const lines = [
    '### Matrix Diagnostics',
    `- **Matrix Version:** ${MATRIX_VERSION}`,
    `- **App ID:** ${MATRIX_APP_ID}`,
    `- **Node Runtime:** ${process.version}`,
    `- **OS:** ${osSummary}`,
    `- **Sandbox Tier:** ${deps.sandboxTier}`,
    `- **Vault Backend:** ${deps.vaultBackend || 'unknown'}`,
    `- **Configured Providers:** ${providers.length ? providers.join(', ') : 'none'}`,
    `- **Enabled Models:** ${deps.enabledModelCount}`,
    `- **Settings:** sandboxMode=${deps.settings.sandboxMode}, uiTheme=${deps.settings.uiTheme}, memoryBackend=${deps.settings.memoryBackend}, updateCheckEnabled=${deps.settings.updateCheckEnabled}, localProxyEnabled=${deps.settings.localProxyEnabled}, daemonProxyEnabled=${deps.settings.daemonProxyEnabled}`,
  ];

  if (input.description?.trim()) {
    lines.push('', '### Description', input.description.trim());
  }
  if (errors.length > 0) {
    lines.push('', '### Recent Errors', '```text', ...errors, '```');
  }

  const anonymized = anonymizeHomeDir(lines.join('\n'));
  const scrubbed = deps.dlpFirewall.scrub(anonymized);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  const params = new URLSearchParams({
    template: 'bug_report.yml',
    title: input.title?.trim() || `[Bug] v${MATRIX_VERSION}: `,
    version: MATRIX_VERSION,
    os: osSummary,
  });
  const baseUrl = `${GITHUB_BUG_ISSUE_BASE}?${params.toString()}`;
  const remainingBudget = Math.max(200, MAX_ISSUE_URL_LENGTH - baseUrl.length - 32);
  let diagParam = scrubbed.sanitizedText;
  while (encodeURIComponent(diagParam).length > remainingBudget && diagParam.length > 64) {
    diagParam = `${diagParam.slice(0, Math.floor(diagParam.length * 0.85))}\n\n…(truncated; paste full bundle from clipboard)`;
  }
  const issueUrl = `${baseUrl}&diagnostics=${encodeURIComponent(diagParam)}`;

  return {
    markdown: scrubbed.sanitizedText,
    redactedCount: scrubbed.redactedCount,
    matchedCategories: scrubbed.matchedCategories,
    issueUrl,
    fileName: `matrix-diagnostics-${stamp}.md`,
  };
}
