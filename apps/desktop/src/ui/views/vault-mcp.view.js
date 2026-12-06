/** @fileoverview Perspective 4: Zero-Trust Key Enclave, MCP Registry, Skills/Rules & Memory Hub. */
import { renderCustomizationsTab } from '../components/customizations-tabs.js';
import { renderPluginsTab } from '../components/plugins-tab.js';
import { renderVaultModelCatalog } from '../components/vault-model-catalog.js';
import { openEditKeyPolicyModal } from '../components/vault-key-edit-modal.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PROVIDERS = [
  ['gemini', 'Gemini (@google/genai)'], ['anthropic', 'Anthropic Claude'], ['openai', 'OpenAI / Codex'],
  ['openrouter', 'OpenRouter'], ['groq', 'Groq Cloud'], ['deepseek', 'DeepSeek'], ['xai', 'xAI (Grok)'],
  ['mistral', 'Mistral AI'], ['together', 'Together AI'], ['cerebras', 'Cerebras Cloud'],
  ['ollama', 'Ollama (Local)'], ['lm-studio', 'LM Studio (lm-studio)'], ['llama-cpp', 'llama.cpp (llama-cpp)'], ['vllm', 'vLLM (Local)'],
];
const PROVIDER_BADGE = {
  gemini: 'badge-gemini', anthropic: 'badge-anthropic', openai: 'badge-openai', openrouter: 'badge-openrouter',
  groq: 'badge-groq', deepseek: 'badge-deepseek', xai: 'badge-xai', mistral: 'badge-mistral', together: 'badge-together', cerebras: 'badge-cerebras',
  ollama: 'badge-local', 'lm-studio': 'badge-local', 'llama-cpp': 'badge-local', vllm: 'badge-local',
};
const TABS = [
  ['vault', 'Zero-Trust Key Vault'], ['mcp', 'MCP Server Registry'],
  ['skills', 'Skills (SKILL.md) & Rules'], ['plugins', 'Plugins'], ['memory', 'Project Memory (.ag-memory-mcp)'],
];

const el = (tag, cls, text, props, styles) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  if (styles) Object.assign(n.style, styles);
  return n;
};
const mkBtn = (label, cls, onClick) => {
  const b = el('button', `btn btn-sm ${cls || ''}`.trim(), label, { type: 'button' });
  b.addEventListener('click', () => { void onClick(b); });
  return b;
};
const makeField = (label, ctrl) => { const w = el('div'); w.append(el('label', 'field-label', label), ctrl); return w; };
const mkIn = (type, cls, placeholder, props) => el('input', cls, null, { type, placeholder, ...props });

function buildShieldBadge() {
  const [shield, svg, p, txt, top] = [el('div', 'enclave-shield'), document.createElementNS(SVG_NS, 'svg'), document.createElementNS(SVG_NS, 'path'), el('div'), el('div', 'topbar-left', null, null, { gap: '6px' })];
  for (const [k, v] of [['width', '18'], ['height', '18'], ['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', '#34D399'], ['stroke-width', '2']]) svg.setAttribute(k, v);
  p.setAttribute('d', 'M12 2l7 4v6c0 5-3.5 9.5-7 10-3.5-.5-7-5-7-10V6l7-4z');
  svg.appendChild(p);
  top.append(el('span', 'pulse-dot'), el('span', 'mono', 'AES-256-GCM Enclave', null, { fontSize: '11px', fontWeight: '700', color: '#6EE7B7' }));
  txt.append(top, el('div', 'mono muted', 'Write-Only Memory · Plaintext Never Readable', null, { fontSize: '10px' }));
  shield.append(svg, txt);
  return shield;
}

function buildTable(headers, rows) {
  const [tbl, thead, tbody, hr] = [el('table', 'data-table'), el('thead'), el('tbody'), el('tr')];
  for (const h of headers) hr.append(el('th', null, h));
  thead.append(hr);
  for (const cells of rows) { const tr = el('tr'); for (const c of cells) tr.append(c instanceof Node ? c : el('td', c[0], c[1])); tbody.append(tr); }
  tbl.append(thead, tbody);
  return tbl;
}

function renderKeyTable(host, keys, onAction) {
  const [card, head] = [el('div', 'card'), el('div', 'card-header')];
  head.append(el('h3', 'card-title', 'Zero-Trust Key Enclave'), el('span', 'badge mono', `${Array.isArray(keys) ? keys.length : 0} sealed`));
  card.append(head);
  if (!Array.isArray(keys) || !keys.length) { card.append(el('div', 'empty-state', 'No API keys sealed in the enclave yet.')); host.replaceChildren(card); return; }
  const rows = keys.map((k) => {
    const [provTd, statTd, tierTd, stopTd, actTd, actRow] = [el('td'), el('td'), el('td'), el('td'), el('td'), el('div', 'wb-chip-row')];
    provTd.append(el('span', `badge ${PROVIDER_BADGE[k.provider] || ''} mono`, k.provider));
    statTd.append(el('span', `badge ${k.status === 'ACTIVE' ? 'badge-openai' : 'badge-danger'} mono`, k.status));
    tierTd.append(el('span', `badge ${k.isFreeTier ? 'badge-openai' : ''} mono`, k.isFreeTier ? 'FREE ($0)' : 'PAID'));
    stopTd.append(el('span', `badge ${k.hardStopOnLimit ? 'badge-danger' : ''} mono`, k.hardStopOnLimit ? 'YES' : 'NO'));
    actRow.append(
      mkBtn('Edit Caps', null, (b) => onAction('edit', k, b)),
      mkBtn(k.status === 'ACTIVE' ? 'Pause' : 'Resume', null, (b) => onAction('toggle', k, b)),
      mkBtn(k.isFreeTier ? 'Set Paid' : 'Set Free', null, (b) => onAction('toggleFree', k, b)),
      mkBtn('Models', null, (b) => onAction('models', k, b)),
      mkBtn('Discover', 'btn-primary', (b) => onAction('discover', k, b)),
      mkBtn('Revoke', 'btn-danger', (b) => onAction('revoke', k, b)),
    );
    actTd.append(actRow);
    return [['mono muted', k.id], provTd, [null, k.label], ['mono', k.keyHint], statTd, tierTd, ['mono', k.dailyBudgetUsd != null ? `$${Number(k.dailyBudgetUsd).toFixed(2)}` : '—'], ['mono', k.monthlyBudgetUsd != null ? `$${Number(k.monthlyBudgetUsd).toFixed(2)}` : '—'], stopTd, actTd];
  });
  card.append(buildTable(['ID', 'Provider', 'Label', 'Hint', 'Status', 'Tier', 'Daily Cap', 'Monthly Cap', 'Hard Stop', 'Actions'], rows));
  host.replaceChildren(card);
}

function buildPostureCard(ctx) {
  const s = ctx?.state?.settings || {};
  const postureItems = [
    ['Network Binding', 'Loopback 127.0.0.1 Only'],
    ['Content Security Policy', "Strict CSP (script-src 'self')"],
    ['Confidence Gate', (s.confidenceGateEnabled ?? true) ? `${s.confidenceThresholdPct ?? 95}% Mandatory Pre-Exec Gate` : 'Disabled in Settings'],
    ['Anti-Loop & Rigidity', `3-Strike ${(s.threeStrikeEnabled ?? true) ? 'ON' : 'OFF'} · Plan Lock ${(s.planRigidityEnabled ?? true) ? 'ON' : 'OFF'}`],
    ['Execution Isolation', `${s.sandboxMode || 'TIER1_KERNEL'} + Clean Env`],
    ['Secret Storage', 'AES-256-GCM Write-Only Enclave'],
  ];
  const [card, head, right, grid] = [el('div', 'card'), el('div', 'card-header'), el('div', 'topbar-right'), el('div', 'posture-grid')];
  right.append(el('span', 'badge badge-gold', 'Live Settings'), mkBtn('⚙ Settings', null, () => ctx.openSettingsDrawer?.()));
  head.append(el('h3', 'card-title', 'Runtime & Sandbox Posture'), right);
  for (const [k, v] of postureItems) { const item = el('div', 'posture-card'); item.append(el('div', 'kpi-label', k), el('div', 'mono', v, null, { fontSize: '11.5px' })); grid.append(item); }
  card.append(head, grid);
  return card;
}

/**
 * Mounts the Zero-Trust Key Vault, MCP Registry, Skills/Rules & Project Memory hub.
 * @param {HTMLElement} container Target host element for the view.
 * @param {{ invokeIpc: Function, state?: Record<string, any>, openSettingsDrawer?: Function, refreshTopTelemetry?: Function, showToast?: Function }} ctx Shell IPC context.
 * @returns {Promise<void>}
 */
export async function mountVaultMcpView(container, ctx) {
  const [stack, header, titleWrap, titleRow, subtabBar, tabHost, vaultPane] = [el('div', 'view-stack'), el('div', 'view-header'), el('div'), el('div', 'topbar-left', null, null, { gap: '8px' }), el('div', 'subtab-bar'), el('div', 'view-stack'), el('div', 'view-stack')];
  titleRow.append(el('h2', 'view-title', 'Zero-Trust Key Vault & Customizations'), el('span', 'badge badge-gold mono', 'CTRL+4'));
  titleWrap.append(titleRow, el('div', 'muted', 'Write-only AES-256-GCM secret store, MCP server bridges, skill rules, and FTS5 memory.', null, { fontSize: '11.5px' }));
  header.append(titleWrap, buildShieldBadge());

  const [tableHost, discoveredHost, bottomGrid, formCard, formHead] = [el('div'), el('div'), el('div', 'grid-2'), el('form', 'card'), el('div', 'card-header')];
  formHead.append(el('h3', 'card-title', 'Register Sealed API Key'), el('span', 'badge badge-gold mono', 'Wiped from DOM on submit'));
  const providerSelect = el('select', 'select');
  for (const [val, text] of PROVIDERS) providerSelect.append(el('option', null, text, { value: val }));
  const [labelInput, secretInput] = [mkIn('text', 'input', 'e.g. Gemini Production Tier', { required: true }), mkIn('password', 'input mono', 'Paste API key (sealed on Main process)', { required: true, autocomplete: 'off' })];
  const [dailyInput, monthlyInput] = [mkIn('number', 'input mono', 'Optional (e.g. 25.00)', { min: '0', step: '0.01' }), mkIn('number', 'input mono', 'Optional (e.g. 200.00)', { min: '0', step: '0.01' })];
  const [hardStopCheck, freeTierCheck] = [el('input', null, null, { type: 'checkbox', checked: true }), el('input', null, null, { type: 'checkbox', checked: false })];
  const [checkLabel, freeLabel] = [el('label', 'toggle-row'), el('label', 'toggle-row')];
  checkLabel.append(el('span', 'secondary', 'Hard-stop on limit & trigger failover'), hardStopCheck);
  freeLabel.append(el('span', 'secondary', 'Free Tier ($0)'), freeTierCheck);
  const grid = el('div', 'form-grid');
  grid.append(makeField('Provider', providerSelect), makeField('Key Label', labelInput), makeField('Plaintext Secret (Write-Only)', secretInput), makeField('Daily Budget USD', dailyInput), makeField('Monthly Budget USD', monthlyInput), makeField('Circuit Breaker', checkLabel), makeField('Pricing Tier', freeLabel));
  const submitBtn = el('button', 'btn btn-primary', 'Seal Key in Enclave', { type: 'submit' });
  const actions = el('div', 'card-header', null, null, { marginTop: '12px', marginBottom: '0' });
  actions.append(el('span', 'muted mono', 'Only 4-char suffix hint is returned.', null, { fontSize: '11px' }), submitBtn);
  formCard.append(formHead, grid, actions);
  bottomGrid.append(formCard, buildPostureCard(ctx));
  vaultPane.append(tableHost, discoveredHost, bottomGrid);

  let activeDiscoverId = null;
  const reloadKeys = async () => renderKeyTable(tableHost, await ctx.invokeIpc('vault:listMaskedKeys'), handleKeyAction);
  const openCatalog = async (k, source) => {
    const res = await ctx.invokeIpc('vault:listKeyModels', { apiKeyId: k.id });
    activeDiscoverId = k.id;
    renderVaultModelCatalog(discoveredHost, ctx, { ...res, source, onClose: () => { activeDiscoverId = null; discoveredHost.replaceChildren(); } }, () => openCatalog(k, source));
  };
  const handleKeyAction = async (kind, k, b) => {
    b.disabled = true;
    try {
      if (kind === 'edit') { openEditKeyPolicyModal(ctx, k, reloadKeys); return; }
      if (kind === 'toggle') {
        const status = k.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
        await ctx.invokeIpc('vault:updateKey', { id: k.id, status });
        ctx.showToast?.(`Key ${k.label} set to ${status}`); await reloadKeys(); await ctx.refreshTopTelemetry?.();
      } else if (kind === 'toggleFree') {
        await ctx.invokeIpc('vault:updateKey', { id: k.id, isFreeTier: !k.isFreeTier });
        ctx.showToast?.(`Key ${k.label} set to ${!k.isFreeTier ? 'FREE ($0)' : 'PAID'}`); await reloadKeys(); await ctx.refreshTopTelemetry?.();
      } else if (kind === 'models') { await openCatalog(k, 'saved'); }
      else if (kind === 'discover') { const disc = await ctx.invokeIpc('vault:discoverModels', { apiKeyId: k.id }); await openCatalog(k, disc?.source || 'live'); await ctx.refreshModels?.(); }
      else if (kind === 'revoke') { await ctx.invokeIpc('vault:deleteKey', { id: k.id }); if (activeDiscoverId === k.id) { activeDiscoverId = null; discoveredHost.replaceChildren(); } ctx.showToast?.(`Revoked key ${k.label}`); await reloadKeys(); await ctx.refreshTopTelemetry?.(); }
    } catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } finally { if (b.isConnected) b.disabled = false; }
  };

  formCard.addEventListener('submit', async (event) => {
    event.preventDefault();
    const [plaintextKey, label, provider] = [secretInput.value.trim(), labelInput.value.trim(), providerSelect.value];
    if (!plaintextKey || !label) return;
    submitBtn.disabled = true;
    const payload = {
      id: `key-${provider}-${Date.now().toString(36)}`, provider, label, plaintextKey,
      dailyBudgetUsd: dailyInput.value.trim() ? Number(dailyInput.value) : null,
      monthlyBudgetUsd: monthlyInput.value.trim() ? Number(monthlyInput.value) : null,
      hardStopOnLimit: hardStopCheck.checked, isFreeTier: freeTierCheck.checked,
    };
    secretInput.value = '';
    try {
      const masked = await ctx.invokeIpc('vault:storeKey', payload);
      labelInput.value = dailyInput.value = monthlyInput.value = ''; freeTierCheck.checked = false;
      ctx.showToast?.(`Sealed ${masked.provider} key (${masked.keyHint})`);
      await reloadKeys(); await ctx.refreshTopTelemetry?.();
    } catch (err) { ctx.showToast?.(err instanceof Error ? err.message : String(err), 'error'); } finally { submitBtn.disabled = false; }
  });

  const tabBtns = new Map();
  const switchTab = (tabId) => {
    for (const [id, b] of tabBtns) b.classList.toggle('is-active', id === tabId);
    if (tabId === 'vault') { tabHost.replaceChildren(vaultPane); return; }
    const pane = el('div', 'view-stack'); tabHost.replaceChildren(pane);
    if (tabId === 'plugins') { void renderPluginsTab(pane, ctx); return; }
    void renderCustomizationsTab(pane, tabId, ctx);
  };
  for (const [id, label] of TABS) {
    const b = el('button', `subtab-btn${id === 'vault' ? ' is-active' : ''}`, label, { type: 'button' });
    b.addEventListener('click', () => switchTab(id));
    tabBtns.set(id, b); subtabBar.append(b);
  }
  stack.append(header, subtabBar, tabHost); container.replaceChildren(stack);
  switchTab('vault'); await reloadKeys();
}
