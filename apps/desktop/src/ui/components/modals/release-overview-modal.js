/** @fileoverview "What's New" release overview modal and startup statusbar update badge helper. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { mxButton } from '../core/mx-primitives.js';

/** Opens an external URL via Electron shell IPC when available, falling back to a safe blank tab. */
export function openSafeExternalUrl(url) {
  if (!url) return;
  if (typeof window !== 'undefined' && typeof window.matrixDesktop?.openExternalUrl === 'function') {
    void window.matrixDesktop.openExternalUrl(url);
    return;
  }
  if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer');
}

/** Opens the "What's New" / Release Overview dialog in `#modal-root`. */
export function openReleaseOverviewModal(ctx, releaseResult, { onDismissed } = {}) {
  const modalRoot = typeof document !== 'undefined' ? document.getElementById('modal-root') : null;
  if (!modalRoot) return () => {};
  const opener = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const latest = releaseResult?.latestRelease || null;
  const currentVersion = releaseResult?.currentVersion || '1.0.0';
  const latestVersion = releaseResult?.latestVersion || currentVersion;
  const asset = latest?.recommendedAsset || null;

  const close = () => {
    modalRoot.replaceChildren();
    window.removeEventListener('keydown', onKey);
    opener?.focus?.();
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); close(); }
  };

  const highlightsList = Array.isArray(latest?.highlights) && latest.highlights.length > 0
    ? h('ul', { className: 'mx-small' }, latest.highlights.map((line) => h('li', null, line)))
    : h('p', { className: 'mx-small' }, latest ? 'See full release notes for details.' : 'You are running the latest known version.');

  const breakingBlock = Array.isArray(latest?.breakingChanges) && latest.breakingChanges.length > 0
    ? h('div', { className: 'mx-token-banner' },
      h('strong', null, 'Breaking Changes'),
      h('ul', { className: 'mx-small' }, latest.breakingChanges.map((item) => h('li', null, item))),
    )
    : null;

  const copyShaBtn = asset?.sha256
    ? mxButton({
      label: 'Copy SHA-256',
      size: 'sm',
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(asset.sha256);
          ctx?.showToast?.('SHA-256 checksum copied');
        } catch {
          ctx?.showToast?.('Could not copy checksum', 'error');
        }
      },
    })
    : null;

  const downloadBtn = asset?.url
    ? mxButton({
      label: `Download (${asset.filename})`,
      variant: 'primary',
      size: 'sm',
      onClick: () => openSafeExternalUrl(asset.url),
    })
    : null;

  const notesBtn = latest?.releaseUrl
    ? mxButton({
      label: 'View Release Notes',
      size: 'sm',
      onClick: () => openSafeExternalUrl(latest.releaseUrl),
    })
    : null;

  const dismissBtn = releaseResult?.updateAvailable && latestVersion
    ? mxButton({
      label: 'Dismiss This Version',
      size: 'sm',
      onClick: async () => {
        try {
          await ctx.invokeIpc('release:dismissUpdate', { version: latestVersion });
          ctx?.showToast?.(`Dismissed update notice for v${latestVersion}`);
          onDismissed?.(latestVersion);
        } finally {
          close();
        }
      },
    })
    : null;

  const laterBtn = mxButton({ label: releaseResult?.updateAvailable ? 'Remind Me Later' : 'Close', size: 'sm', onClick: close });
  const versionLine = releaseResult?.updateAvailable
    ? `v${currentVersion} -> v${latestVersion}${latest?.publishedAt ? ` · ${String(latest.publishedAt).slice(0, 10)}` : ''}`
    : `Current version: v${currentVersion}`;

  const backdrop = h('div', { className: 'mx-scrim-backdrop', onClick: (ev) => { if (ev.target === backdrop) close(); } },
    h('div', { className: 'mx-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': "What's New" },
      h('div', { className: 'mx-dialog-head' },
        h('div', { className: 'mx-field' },
          h('h2', { className: 'mx-sec-title' }, latest?.headline || `Matrix v${latestVersion}`),
          h('span', { className: 'mx-mono mx-small' }, versionLine),
        ),
        h('button', { className: 'mx-icon-btn', type: 'button', 'aria-label': 'Close', onClick: close }, icon('close', { size: 16 })),
      ),
      h('div', { className: 'mx-field' },
        breakingBlock,
        highlightsList,
        h('div', { className: 'mx-inline-actions' }, downloadBtn, copyShaBtn, notesBtn),
      ),
      h('div', { className: 'mx-dialog-foot' }, dismissBtn, laterBtn),
    ),
  );

  window.addEventListener('keydown', onKey);
  modalRoot.replaceChildren(backdrop);
  laterBtn.focus?.();
  return close;
}

/** Runs a non-blocking startup update check and reveals `#sb-update-btn` when a non-dismissed update exists. */
export function checkStartupUpdateBadge(ctx, btnEl) {
  if (!btnEl || typeof ctx?.invokeIpc !== 'function') return;
  void ctx.invokeIpc('release:checkUpdates', { force: false }).then((res) => {
    if (!res?.updateAvailable || !res.latestVersion || res.latestVersion === res.dismissedVersion) {
      btnEl.hidden = true;
      return;
    }
    btnEl.textContent = `Update v${res.latestVersion}`;
    btnEl.title = `Matrix v${res.latestVersion} is available — click to see what's new`;
    btnEl.hidden = false;
    btnEl.onclick = () => openReleaseOverviewModal(ctx, res, {
      onDismissed: () => { btnEl.hidden = true; },
    });
  }).catch(() => { /* non-fatal offline check */ });
}
