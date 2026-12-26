/**
 * @fileoverview Settings UI cards for live Sandbox Containment Status and
 * Browser & Network Safety controls (engine selector, ephemeral session wipe,
 * domain blocklist & optional allowlist). Vanilla ESM, strict CSP (MX-133).
 */
import { h } from '../core/dom.js';
import { mxSwitch } from '../core/mx-primitives.js';

const BROWSER_ENGINES = [
  ['auto', 'Auto-detect (Chromium → Built-in Electron)'],
  ['electron', 'Built-in Electron Chromium'],
  ['chrome', 'Google Chrome'],
  ['edge', 'Microsoft Edge'],
  ['brave', 'Brave'],
  ['chromium', 'Chromium'],
  ['custom', 'Custom Binary Path'],
];

function mkSelect(opts, value, onChange) {
  const sel = h('select', { className: 'mx-select', onChange: () => onChange(sel.value) },
    opts.map(([v, l]) => h('option', { value: v }, l)));
  sel.value = value;
  return sel;
}

function mkField(label, control, hint = null, path = null, fieldCtx = null) {
  const showOv = fieldCtx?.getScope?.() === 'project' && Array.isArray(path);
  const isOv = showOv ? fieldCtx.isOverridden(path) : false;
  return h('div', { className: 'mx-field' },
    h('div', { className: 'mx-field-label-row' },
      h('label', { className: 'mx-field-label' }, label),
      showOv ? h('span', { className: 'mx-inline-actions' },
        h('span', { className: 'mx-override-tag', dataset: { overridden: String(isOv) } }, isOv ? 'overridden' : 'inherited'),
        isOv ? h('button', { className: 'mx-field-reset-btn', type: 'button', textContent: 'Reset', onClick: () => { void fieldCtx.resetField(path); } }) : null,
      ) : null,
    ),
    control,
    hint ? h('div', { className: 'mx-small' }, hint) : null,
  );
}

function parseLines(raw) {
  return String(raw ?? '').split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

const TIER2_IMAGE_PRESETS = [
  ['node:24-bookworm', 'Node 24 + Git + Python (Default)'],
  ['node:24-alpine', 'Minimal Node 24 (Alpine)'],
  ['python:3.12-slim', 'Python 3.12 Slim'],
  ['rust:1.85-slim', 'Rust 1.85 Slim'],
  ['golang:1.24-bookworm', 'Go 1.24 + Git (Bookworm)'],
  ['mcr.microsoft.com/devcontainers/base:ubuntu', 'Ubuntu Devcontainer + Git'],
];

/** Renders the read-only Sandbox Containment Status card from `settings:getEffective`. */
export function renderSandboxStatusCard(sandboxStatus, draft = null, setField = null, fieldCtx = null) {
  const status = sandboxStatus || {};
  const tier = status.effectiveTier || 'Unknown';
  const isDegraded = tier.startsWith('HOST_DEGRADED');
  const runtimes = [
    ['Docker', Boolean(status.hasDocker)],
    ['Podman', Boolean(status.hasPodman)],
    ['Linux bwrap', Boolean(status.hasBwrap && status.bwrapUserNsOk)],
    ['macOS Seatbelt', Boolean(status.hasSandboxExec)],
    ['WSL2 bwrap', Boolean(status.hasWslBwrap)],
  ];
  const detected = runtimes.filter(([, ok]) => ok).map(([name]) => name);

  let imageField = null;
  let customImageField = null;
  if (draft && typeof setField === 'function') {
    const curImg = draft.sandboxContainerImage || 'node:24-bookworm';
    const isPreset = TIER2_IMAGE_PRESETS.some(([img]) => img === curImg);
    const customIn = h('input', {
      className: 'mx-input mx-mono',
      type: 'text',
      value: isPreset ? '' : curImg,
      placeholder: 'e.g. my-registry.io/org/dev-image:latest',
      onInput: () => setField(['sandboxContainerImage'], customIn.value.trim(), { debounce: true }),
    });
    customImageField = mkField(
      'Custom Tier-2 Container Image',
      customIn,
      'Enter any valid Docker/OCI image reference.',
      ['sandboxContainerImage'],
      fieldCtx,
    );
    customImageField.hidden = isPreset;
    imageField = mkField(
      'Tier-2 Container Image',
      mkSelect([...TIER2_IMAGE_PRESETS, ['__custom__', 'Custom Image…']], isPreset ? curImg : '__custom__', (v) => {
        if (v === '__custom__') {
          customImageField.hidden = false;
          customIn.focus();
        } else {
          customImageField.hidden = true;
          setField(['sandboxContainerImage'], v);
        }
      }),
      'Default OCI image for Tier-2 containers. Overridable per project; auto-reads .devcontainer/devcontainer.json if present.',
      ['sandboxContainerImage'],
      fieldCtx,
    );
  }

  return h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Sandbox Containment Status'),
    h('div', { className: 'mx-form-grid' },
      h('div', { className: 'mx-field' },
        h('span', { className: 'mx-field-label' }, 'Host Platform'),
        h('div', { className: 'mx-mono' }, status.platform || 'unknown'),
      ),
      h('div', { className: 'mx-field' },
        h('span', { className: 'mx-field-label' }, 'Effective Sandbox Tier'),
        h('div', { className: 'mx-mono', dataset: { degraded: String(isDegraded) } }, tier),
      ),
      h('div', { className: 'mx-field' },
        h('span', { className: 'mx-field-label' }, 'Detected Isolation Backends'),
        h('div', { className: 'mx-small mx-mono' }, detected.length ? detected.join(', ') : 'None (approval gates enforced)'),
      ),
    ),
    imageField,
    customImageField,
    h('div', { className: 'mx-small' },
      isDegraded
        ? 'No OS/container sandbox daemon is active. Non-read-only shell commands require explicit human approval, and unattended cron shell runs fail closed.'
        : 'Credential directories (~/.ssh, ~/.aws, ~/.matrix), .git/hooks, and .git/config are protected by policy. Unattended runs fail closed if isolation is unavailable.',
    ),
  );
}

/** Renders the Browser & Network Safety settings card. */
export function renderBrowserSafetyCard(draft, setField, fieldCtx = null) {
  const bs = draft?.browserSafety || {};
  const engine = bs.engine || 'auto';

  const customPathIn = h('input', {
    className: 'mx-input mx-mono',
    type: 'text',
    value: bs.customBinaryPath || '',
    placeholder: '/path/to/chrome or C:\\Path\\to\\chrome.exe',
    onInput: () => setField(['browserSafety', 'customBinaryPath'], customPathIn.value, { debounce: true }),
  });
  const customPathField = mkField(
    'Custom Browser Binary Path',
    customPathIn,
    'Used only when Browser Engine is set to Custom Binary Path.',
    ['browserSafety', 'customBinaryPath'],
    fieldCtx,
  );
  customPathField.hidden = engine !== 'custom';

  const blocklistTa = h('textarea', {
    className: 'mx-textarea mx-mono',
    rows: 4,
    value: (bs.networkBlocklist || []).join('\n'),
    placeholder: 'One domain or wildcard per line (e.g. *.ads.example)',
    onInput: () => setField(['browserSafety', 'networkBlocklist'], parseLines(blocklistTa.value), { debounce: true }),
  });

  const allowlistTa = h('textarea', {
    className: 'mx-textarea mx-mono',
    rows: 3,
    value: (bs.networkAllowlist || []).join('\n'),
    placeholder: 'Optional: leave blank to allow all non-blocked public domains',
    onInput: () => setField(['browserSafety', 'networkAllowlist'], parseLines(allowlistTa.value), { debounce: true }),
  });

  return h('section', { className: 'mx-settings-card' },
    h('h3', { className: 'mx-sec-title' }, 'Browser & Network Safety'),
    h('div', { className: 'mx-form-grid' },
      mkField(
        'Browser Engine',
        mkSelect(BROWSER_ENGINES, engine, (v) => {
          customPathField.hidden = v !== 'custom';
          setField(['browserSafety', 'engine'], v);
        }),
        'Falls back to Matrix’s built-in Electron Chromium if no external Chromium browser is installed (e.g. macOS Safari-only or minimal Linux).',
        ['browserSafety', 'engine'],
        fieldCtx,
      ),
      customPathField,
    ),
    mxSwitch({
      label: 'Clear cookies, storage, and cache after every agent browser session (Ephemeral Mode)',
      checked: bs.ephemeralSessions ?? true,
      onChange: (v) => setField(['browserSafety', 'ephemeralSessions'], v),
    }),
    mxSwitch({
      label: 'Show live browser preview pane during headless web browsing',
      checked: bs.showHeadlessPreview ?? false,
      onChange: (v) => setField(['browserSafety', 'showHeadlessPreview'], v),
    }),
    mkField(
      'Network Blocklist',
      blocklistTa,
      'Always enforced before allowlist rules. Supports exact domains and *.wildcard.domain patterns.',
      ['browserSafety', 'networkBlocklist'],
      fieldCtx,
    ),
    mkField(
      'Network Allowlist (Optional)',
      allowlistTa,
      'When non-empty, agent web browsing and egress proxy only permit matching domains.',
      ['browserSafety', 'networkAllowlist'],
      fieldCtx,
    ),
  );
}
