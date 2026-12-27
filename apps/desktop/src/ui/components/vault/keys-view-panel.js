/** @fileoverview Keys perspective (`Ctrl+7`): Sealed API Key table, write-only Add Key drawer, Security Posture, and Model Catalog. */
import { h } from '../core/dom.js';
import { icon } from '../core/icon.js';
import { mxButton, mxEmptyState, mxOverflowMenu, mxProviderChip, mxStatus, mxSwitch } from '../core/mx-primitives.js';
import { openMxConfirmDialog, openMxDrawer } from '../core/mx-overlays.js';
import { renderVaultModelCatalog } from './vault-model-catalog.js';
import { openEditKeyPolicyModal } from './vault-key-edit-modal.js';

const PROVIDERS = [
  ['gemini', 'Gemini (@google/genai)'], ['anthropic', 'Anthropic Claude'], ['openai', 'OpenAI / Codex'],
  ['openrouter', 'OpenRouter (Gateway)'], ['groq', 'Groq Cloud'], ['deepseek', 'DeepSeek'], ['xai', 'xAI (Grok)'],
  ['mistral', 'Mistral AI'], ['together', 'Together AI'], ['cerebras', 'Cerebras Cloud'],
  ['ollama', 'Ollama (Local)'], ['lm-studio', 'LM Studio (lm-studio)'], ['llama-cpp', 'llama.cpp (llama-cpp)'], ['vllm', 'vLLM (Local)'],
];

function openAddKeyDrawer(ctx, onAdded) {
  openMxDrawer({
    title: 'Add API key',
    subtitle: 'Write-only AES-256-GCM enclave. Plaintext is wiped from the DOM on submit.',
    renderBody: (body, close) => {
      const providerSel = h('select', { className: 'mx-select' }, PROVIDERS.map(([v, l]) => h('option', { value: v }, l)));
      const labelIn = h('input', { className: 'mx-input', type: 'text', required: true, placeholder: 'e.g. Gemini Production Tier' });
      const secretIn = h('input', { className: 'mx-input mx-mono', type: 'password', required: true, autocomplete: 'off', placeholder: 'Paste API key (sealed on main process)' });
      const dailyIn = h('input', { className: 'mx-input mx-mono mx-tabular', type: 'number', min: '0', step: '0.01', placeholder: 'Optional (e.g. 25.00)' });
      const monthlyIn = h('input', { className: 'mx-input mx-mono mx-tabular', type: 'number', min: '0', step: '0.01', placeholder: 'Optional (e.g. 200.00)' });
      let hardStop = true;
      let isFreeTier = false;

      const submitBtn = h('button', { className: 'mx-btn mx-btn--primary', type: 'submit', textContent: 'Seal Key in Enclave' });
      const form = h('form', {
        className: 'mx-drawer-form',
        onSubmit: async (ev) => {
          ev.preventDefault();
          const plaintextKey = secretIn.value.trim();
          const label = labelIn.value.trim();
          const provider = providerSel.value;
          if (!plaintextKey || !label) return;
          submitBtn.disabled = true;
          secretIn.value = '';
          try {
            const masked = await ctx.invokeIpc('vault:storeKey', {
              id: `key-${provider}-${Date.now().toString(36)}`,
              provider,
              label,
              plaintextKey,
              dailyBudgetUsd: dailyIn.value.trim() ? Number(dailyIn.value) : null,
              monthlyBudgetUsd: monthlyIn.value.trim() ? Number(monthlyIn.value) : null,
              hardStopOnLimit: hardStop,
              isFreeTier,
            });
            ctx.showToast?.(`Sealed ${masked.provider} key (${masked.keyHint})`);
            await onAdded?.();
            await ctx.refreshTopTelemetry?.();
            close();
          } catch (err) {
            ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
            submitBtn.disabled = false;
          }
        },
      },
        h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Provider'), providerSel),
        h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Key label'), labelIn),
        h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Plaintext secret (write-only)'), secretIn),
        h('div', { className: 'mx-form-grid' },
          h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Daily cap (USD)'), dailyIn),
          h('div', { className: 'mx-field' }, h('label', { className: 'mx-field-label' }, 'Monthly cap (USD)'), monthlyIn),
        ),
        mxSwitch({ label: 'Hard-stop on limit & trigger failover', checked: true, onChange: (v) => { hardStop = v; } }),
        mxSwitch({ label: 'Free Tier ($0)', checked: false, onChange: (v) => { isFreeTier = v; } }),
        h('div', { className: 'mx-inline-actions' }, submitBtn, mxButton({ label: 'Cancel', variant: 'ghost', onClick: close })),
      );
      body.append(form);
    },
  });
}

function buildPostureSection(ctx) {
  const s = ctx?.state?.settings || {};
  const items = [
    ['Network Binding', 'Loopback 127.0.0.1 Only'],
    ['Content Security Policy', "Strict CSP (script-src 'self')"],
    ['Execution Isolation', `${s.sandboxMode || 'TIER1_KERNEL'} + Clean Env`],
    ['Secret Storage', 'AES-256-GCM Write-Only Enclave'],
  ];

  return h('section', { className: 'mx-tool-card' },
    h('div', { className: 'mx-tool-head' },
      h('h2', { className: 'mx-sec-title' }, 'Runtime & Sandbox Posture'),
      mxButton({
        label: 'Settings',
        iconName: 'settings',
        size: 'sm',
        onClick: () => { void ctx.openSettingsDrawer?.(); },
      }),
    ),
    h('div', { className: 'mx-posture-grid' },
      items.map(([k, v]) => h('div', { className: 'mx-posture-row' },
        h('span', { className: 'mx-posture-label' }, k),
        h('span', { className: 'mx-posture-val' }, v),
      )),
    ),
  );
}

/** Mounts the Keys perspective (`vaultTab === 'vault'`) into `container`. */
export async function renderKeysViewPanel(container, ctx) {
  const tableHost = h('div');
  const catalogHost = h('div');
  let activeDiscoverId = null;

  const reloadKeys = async () => {
    const keys = await ctx.invokeIpc('vault:listMaskedKeys');
    paintTable(Array.isArray(keys) ? keys : []);
  };

  const openCatalog = async (k, source, error) => {
    const res = await ctx.invokeIpc('vault:listKeyModels', { apiKeyId: k.id });
    activeDiscoverId = k.id;
    renderVaultModelCatalog(catalogHost, ctx, {
      ...res,
      source,
      error,
      onClose: () => { activeDiscoverId = null; catalogHost.replaceChildren(); },
    });
  };

  const handleAction = async (kind, k) => {
    try {
      if (kind === 'edit') { openEditKeyPolicyModal(ctx, k, reloadKeys, { onSecretReplaced: () => handleAction('discover', k) }); return; }
      if (kind === 'replace') { openEditKeyPolicyModal(ctx, k, reloadKeys, { focusRotate: true, onSecretReplaced: () => handleAction('discover', k) }); return; }
      if (kind === 'toggle') {
        const status = k.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
        await ctx.invokeIpc('vault:updateKey', { id: k.id, status });
        ctx.showToast?.(`Key ${k.label} set to ${status}`);
        await reloadKeys();
        await ctx.refreshTopTelemetry?.();
      } else if (kind === 'toggleFree') {
        await ctx.invokeIpc('vault:updateKey', { id: k.id, isFreeTier: !k.isFreeTier });
        ctx.showToast?.(`Key ${k.label} set to ${!k.isFreeTier ? 'FREE ($0)' : 'PAID'}`);
        await reloadKeys();
        await ctx.refreshTopTelemetry?.();
      } else if (kind === 'models') {
        await openCatalog(k, 'saved');
      } else if (kind === 'discover') {
        const disc = await ctx.invokeIpc('vault:discoverModels', { apiKeyId: k.id });
        if (disc?.error) ctx.showToast?.(`Discovery failed for ${k.label}: ${disc.error}`, 'error');
        await openCatalog(k, disc?.source || 'live', disc?.error);
        await ctx.refreshModels?.();
      } else if (kind === 'revoke') {
        openMxConfirmDialog({
          title: 'Revoke API key',
          message: `Revoke "${k.label}" (${k.keyHint}) from the enclave?`,
          confirmLabel: 'Revoke key',
          destructive: true,
          onConfirm: async () => {
            await ctx.invokeIpc('vault:deleteKey', { id: k.id });
            if (activeDiscoverId === k.id) { activeDiscoverId = null; catalogHost.replaceChildren(); }
            ctx.showToast?.(`Revoked key ${k.label}`);
            await reloadKeys();
            await ctx.refreshTopTelemetry?.();
          },
        });
      }
    } catch (err) {
      ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const paintTable = (keys) => {
    if (!keys.length) {
      tableHost.replaceChildren(h('section', { className: 'mx-tool-card' },
        mxEmptyState({
          title: 'No API keys sealed yet',
          description: 'Seal an API key in the write-only enclave to unlock cloud or gateway models.',
          actions: [mxButton({ label: 'Add key', iconName: 'add', variant: 'primary', onClick: () => openAddKeyDrawer(ctx, reloadKeys) })],
        }),
      ));
      return;
    }

    const tbody = h('tbody', null, keys.map((k) => {
      const capDaily = k.dailyBudgetUsd != null ? `$${Number(k.dailyBudgetUsd).toFixed(2)}` : '—';
      const capMonthly = k.monthlyBudgetUsd != null ? `$${Number(k.monthlyBudgetUsd).toFixed(2)}` : '—';
      const isAct = k.status === 'ACTIVE';
      return h('tr', null,
        h('td', null,
          h('div', { className: 'mx-key-cell' },
            mxProviderChip(k.provider, { showGateway: false, modelLabel: k.label || k.provider }),
            h('div', { className: 'mx-meta-line' }, `${k.provider} · ${k.id}`),
          ),
        ),
        h('td', { className: 'mx-mono' }, k.keyHint || '—'),
        h('td', { title: k.status === 'AUTH_FAILED' ? 'Provider rejected this key (401/403) — use Replace key to update it' : undefined }, mxStatus(k.status === 'AUTH_FAILED' ? 'failed' : (isAct ? 'done' : 'paused'), { text: k.status })),
        h('td', { className: 'mx-mono' }, k.isFreeTier ? 'Free ($0)' : 'Paid'),
        h('td', { className: 'mx-mono mx-tabular' }, `${capDaily} / ${capMonthly}`),
        h('td', { className: 'mx-mono', title: k.hardStopOnLimit ? 'Blocks dispatch and triggers failover when spend cap is reached' : 'Warns in telemetry when spend cap is reached without blocking' }, k.hardStopOnLimit ? 'Hard stop' : 'Soft warn'),
        h('td', { className: 'mx-num' },
          h('div', { className: 'mx-key-actions' },
            mxButton({ label: 'Discover', size: 'sm', variant: 'primary', title: 'Query this provider for live models available to this API key', onClick: () => { void handleAction('discover', k); } }),
            mxOverflowMenu({
              triggerLabel: `More actions for ${k.label}`,
              items: [
                { label: 'Edit caps', icon: 'edit', onSelect: () => { void handleAction('edit', k); } },
                { label: 'Replace key', icon: 'key-sealed', onSelect: () => { void handleAction('replace', k); } },
                { label: isAct ? 'Pause' : 'Resume', icon: isAct ? 'pause' : 'play', onSelect: () => { void handleAction('toggle', k); } },
                { label: k.isFreeTier ? 'Set paid' : 'Set free', icon: 'usage', onSelect: () => { void handleAction('toggleFree', k); } },
                { label: 'Models', icon: 'model', onSelect: () => { void handleAction('models', k); } },
                { label: 'Revoke', icon: 'trash', danger: true, onSelect: () => { void handleAction('revoke', k); } },
              ],
            }),
          ),
        ),
      );
    }));

    tableHost.replaceChildren(h('section', { className: 'mx-tool-card' },
      h('div', { className: 'mx-tool-head' },
        h('h2', { className: 'mx-sec-title' }, 'Sealed API Keys'),
        h('span', { className: 'mx-tag' }, `${keys.length} sealed`),
      ),
      h('table', { className: 'mx-table' },
        h('thead', null, h('tr', null,
          h('th', null, 'Key & Provider'),
          h('th', null, 'Hint'),
          h('th', null, 'Status'),
          h('th', null, 'Tier'),
          h('th', null, 'Daily / Monthly'),
          h('th', null, 'Limit'),
          h('th', { className: 'mx-num' }, 'Actions'),
        )),
        tbody,
      ),
    ));
  };

  const header = h('header', { className: 'mx-view-header' },
    h('div', { className: 'mx-view-head-left' },
      h('h1', { className: 'mx-title' }, 'Keys'),
      h('div', { className: 'mx-small' }, 'Write-only AES-256-GCM enclave for provider and gateway credentials.'),
    ),
    h('div', { className: 'mx-view-head-right' },
      h('span', { className: 'mx-enclave-badge', title: 'Keys are encrypted with your OS Keychain / DPAPI master key and are never readable back in plaintext' }, icon('lock', { size: 16 }), 'AES-256-GCM write-only'),
      mxButton({ label: 'Add key', iconName: 'add', variant: 'primary', onClick: () => openAddKeyDrawer(ctx, reloadKeys) }),
    ),
  );

  container.replaceChildren(h('div', { className: 'mx-keys-view' }, header, tableHost, catalogHost, buildPostureSection(ctx)));
  await reloadKeys();
}
