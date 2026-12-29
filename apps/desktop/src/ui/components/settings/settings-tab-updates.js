/** @fileoverview Settings tab for Version/Updates, Previous Versions & DB Rollback, and Bug Reporting. */
import { h } from '../core/dom.js';
import { renderSafeMarkdown } from '../core/markdown-renderer.js';
import { mxButton, mxEmptyState, mxSwitch } from '../core/mx-primitives.js';
import { openMxConfirmDialog } from '../core/mx-overlays.js';
import { openReleaseOverviewModal, openSafeExternalUrl } from '../modals/release-overview-modal.js';

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/** Renders the "Updates & Diagnostics" Settings tab. */
export async function renderUpdatesTab(host, draft, setField, ctx) {
  host.replaceChildren(h('div', { className: 'mx-small mx-mono' }, 'Loading update and backup status...'));

  const [updateSettled, backupSettled] = await Promise.allSettled([
    ctx.invokeIpc('release:checkUpdates', { force: false }),
    ctx.invokeIpc('release:listBackups'),
  ]);
  let releaseState = updateSettled.status === 'fulfilled' ? updateSettled.value : null;
  let backupState = backupSettled.status === 'fulfilled' ? backupSettled.value : { backups: [], pendingRestore: null };
  let diagResult = null;
  let diagDesc = '';

  const paint = () => {
    const curVer = releaseState?.currentVersion || '1.0.0';
    const checkedLabel = releaseState?.checkedAt ? `Last checked ${String(releaseState.checkedAt).slice(0, 16).replace('T', ' ')} UTC` : 'Not checked yet';
    const statusTone = releaseState?.updateAvailable ? 'warn' : (releaseState?.error ? 'danger' : 'ok');
    const statusText = releaseState?.updateAvailable
      ? `Update v${releaseState.latestVersion} available`
      : (releaseState?.error ? 'Offline / check failed' : 'Up to date');

    const updatesCard = h('section', { className: 'mx-settings-card' },
      h('div', { className: 'mx-settings-card-head' },
        h('div', { className: 'mx-field' },
          h('h3', { className: 'mx-sec-title' }, 'Version & Updates'),
          h('span', { className: 'mx-small mx-mono' }, `Matrix v${curVer} · ${checkedLabel}`),
        ),
        h('span', { className: 'mx-tag', dataset: { tone: statusTone } }, statusText),
      ),
      mxSwitch({
        label: 'Automatically check for updates on startup (12h cache, privacy-safe)',
        checked: draft.updateCheckEnabled ?? true,
        onChange: (v) => setField(['updateCheckEnabled'], v),
      }),
      releaseState?.error ? h('div', { className: 'mx-field-hint' }, `Last error: ${releaseState.error}`) : null,
      h('div', { className: 'mx-inline-actions' },
        mxButton({
          label: 'Check Now',
          size: 'sm',
          onClick: async (ev) => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Checking...';
            try {
              releaseState = await ctx.invokeIpc('release:checkUpdates', { force: true });
              ctx.showToast?.(releaseState?.updateAvailable ? `Matrix v${releaseState.latestVersion} is available` : 'No newer release found');
            } catch (err) {
              ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
            } finally {
              paint();
            }
          },
        }),
        mxButton({
          label: "What's New",
          size: 'sm',
          onClick: () => openReleaseOverviewModal(ctx, releaseState || { currentVersion: curVer }, {
            onDismissed: (v) => { if (releaseState) releaseState.dismissedVersion = v; paint(); },
          }),
        }),
        releaseState?.updateAvailable && releaseState?.latestRelease?.recommendedAsset?.url
          ? mxButton({
            label: `Download v${releaseState.latestVersion}`,
            variant: 'primary',
            size: 'sm',
            onClick: () => openSafeExternalUrl(releaseState.latestRelease.recommendedAsset.url),
          })
          : null,
      ),
    );

    const prevReleases = Array.isArray(releaseState?.previousReleases) ? releaseState.previousReleases : [];
    const backups = Array.isArray(backupState?.backups) ? backupState.backups : [];

    const pendingBanner = backupState?.pendingRestore
      ? h('div', { className: 'mx-token-banner' },
        h('div', { className: 'mx-field' },
          h('strong', null, `Rollback staged: ${backupState.pendingRestore}`),
          h('span', { className: 'mx-small' }, 'Restart Matrix to apply this database snapshot. A safety copy of the current DB will be saved first.'),
        ),
        h('div', { className: 'mx-inline-actions' },
          mxButton({
            label: 'Cancel Staged Restore',
            size: 'sm',
            onClick: async () => {
              await ctx.invokeIpc('release:cancelPendingRestore');
              backupState = await ctx.invokeIpc('release:listBackups');
              ctx.showToast?.('Cancelled staged database restore');
              paint();
            },
          }),
          typeof window !== 'undefined' && typeof window.matrixDesktop?.quitDaemon === 'function'
            ? mxButton({ label: 'Quit to Apply', variant: 'danger', size: 'sm', onClick: () => { void window.matrixDesktop.quitDaemon(); } })
            : null,
        ),
      )
      : null;

    const rollbackCard = h('section', { className: 'mx-settings-card' },
      h('div', { className: 'mx-settings-card-head' },
        h('div', { className: 'mx-field' },
          h('h3', { className: 'mx-sec-title' }, 'Previous Versions & Database Rollback'),
          h('span', { className: 'mx-small' }, 'Matrix automatically snapshots global.db before version upgrades (keeps last 5).'),
        ),
        mxButton({
          label: 'Create Backup Now',
          size: 'sm',
          onClick: async () => {
            try {
              const created = await ctx.invokeIpc('release:createBackup', { label: curVer });
              backupState = await ctx.invokeIpc('release:listBackups');
              ctx.showToast?.(`Created backup ${created.fileName}`);
              paint();
            } catch (err) {
              ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
            }
          },
        }),
      ),
      pendingBanner,
      backups.length > 0
        ? backups.map((b) => h('div', { className: 'mx-list-row' },
          h('div', { className: 'mx-field' },
            h('strong', { className: 'mx-mono' }, b.fileName),
            h('span', { className: 'mx-meta-line' }, `v${b.version} · ${formatBytes(b.sizeBytes)} · ${String(b.createdAt || '').slice(0, 16).replace('T', ' ')} UTC`),
          ),
          mxButton({
            label: 'Stage Rollback',
            size: 'sm',
            onClick: () => openMxConfirmDialog({
              title: 'Stage database rollback',
              message: `Schedule "${b.fileName}" to replace global.db on the next Matrix startup? Your current database will be backed up first.`,
              confirmLabel: 'Stage Rollback',
              destructive: true,
              onConfirm: async () => {
                await ctx.invokeIpc('release:stageRestore', { fileName: b.fileName });
                backupState = await ctx.invokeIpc('release:listBackups');
                ctx.showToast?.('Rollback staged — restart Matrix to apply');
                paint();
              },
            }),
          }),
        ))
        : mxEmptyState({ title: 'No backups yet', description: 'Pre-upgrade and manual global.db snapshots will appear here.' }),
      prevReleases.length > 0
        ? h('div', { className: 'mx-field' },
          h('span', { className: 'mx-field-label' }, 'Previous Releases'),
          prevReleases.map((r) => h('div', { className: 'mx-list-row' },
            h('div', { className: 'mx-field' },
              h('strong', null, r.headline || `Matrix ${r.tag}`),
              h('span', { className: 'mx-meta-line' }, `${r.tag}${r.publishedAt ? ` · ${String(r.publishedAt).slice(0, 10)}` : ''}`),
            ),
            mxButton({
              label: r.recommendedAsset ? 'Download' : 'Release Notes',
              size: 'sm',
              onClick: () => openSafeExternalUrl(r.recommendedAsset?.url || r.releaseUrl),
            }),
          )),
        )
        : null,
    );

    const descInput = h('textarea', {
      className: 'mx-textarea',
      rows: 3,
      value: diagDesc,
      placeholder: 'Optional short description of what happened...',
      onInput: () => { diagDesc = descInput.value; },
    });

    const diagCard = h('section', { className: 'mx-settings-card' },
      h('h3', { className: 'mx-sec-title' }, 'Diagnostics & Bug Reporting'),
      h('div', { className: 'mx-field-hint' }, 'Bundles Matrix version, OS, sandbox tier, vault backend, and enabled provider names. All secrets and home directory paths are scrubbed by the DLP firewall.'),
      descInput,
      h('div', { className: 'mx-inline-actions' },
        mxButton({
          label: 'Generate & Copy Diagnostics',
          size: 'sm',
          onClick: async () => {
            try {
              diagResult = await ctx.invokeIpc('diagnostics:buildBugReport', { description: diagDesc });
              await navigator.clipboard?.writeText?.(diagResult.markdown);
              ctx.showToast?.(`Diagnostics copied (${diagResult.redactedCount} secret(s) redacted)`);
              paint();
            } catch (err) {
              ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
            }
          },
        }),
        mxButton({
          label: 'Report a Bug on GitHub',
          variant: 'primary',
          size: 'sm',
          onClick: async () => {
            try {
              const bundle = diagResult || await ctx.invokeIpc('diagnostics:buildBugReport', { description: diagDesc });
              diagResult = bundle;
              openSafeExternalUrl(bundle.issueUrl);
              paint();
            } catch (err) {
              ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
            }
          },
        }),
      ),
      diagResult
        ? h('details', { open: true, className: 'mx-field' },
          h('summary', { className: 'mx-small mx-mono' }, `Scrubbed preview (${diagResult.redactedCount} redaction(s))`),
          h('div', { className: 'mx-diag-preview' }, renderSafeMarkdown(diagResult.markdown)),
        )
        : null,
    );

    host.replaceChildren(updatesCard, rollbackCard, diagCard);
  };

  paint();
}
