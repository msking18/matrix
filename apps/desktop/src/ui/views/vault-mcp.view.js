/** @fileoverview Perspective 4 router: Keys (`vaultTab === 'vault'`) & Tools (`mcp | skills | plugins | memory`). */
import { h } from '../components/core/dom.js';
import { renderKeysViewPanel } from '../components/vault/keys-view-panel.js';
import { renderCustomizationsTab } from '../components/vault/customizations-tabs.js';
import { renderPluginsTab } from '../components/vault/plugins-tab.js';

const TOOL_TABS = [
  ['mcp', 'MCP servers'],
  ['skills', 'Skills & rules'],
  ['plugins', 'Plugins'],
  ['memory', 'Memory'],
];

/** Mounts Keys (`vaultTab === 'vault'`) or Tools (`mcp | skills | plugins | memory`) into `container`. */
export async function mountVaultMcpView(container, ctx) {
  if (ctx?.state?.vaultTab === 'vault') {
    await renderKeysViewPanel(container, ctx);
    return;
  }

  const showMemory = (ctx?.state?.settings?.memoryBackend ?? 'builtin') === 'builtin';
  const tabs = showMemory ? TOOL_TABS : TOOL_TABS.filter(([id]) => id !== 'memory');
  let activeTab = tabs.some(([id]) => id === ctx?.state?.vaultTab) ? ctx.state.vaultTab : 'mcp';
  const navBtns = new Map();
  const nav = h('nav', { className: 'mx-tools-nav', 'aria-label': 'Tools sections' });
  const pane = h('div', { className: 'mx-tools-pane' });

  const switchTab = (tabId) => {
    activeTab = tabId;
    if (ctx?.state) ctx.state.vaultTab = tabId;
    for (const [id, b] of navBtns) {
      if (id === activeTab) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
    pane.replaceChildren();
    if (tabId === 'plugins') { void renderPluginsTab(pane, ctx); return; }
    void renderCustomizationsTab(pane, tabId, ctx);
  };

  for (const [id, label] of tabs) {
    const b = h('button', {
      className: 'mx-tools-nav-btn',
      type: 'button',
      textContent: label,
      onClick: () => switchTab(id),
    });
    navBtns.set(id, b);
    nav.append(b);
  }

  const header = h('header', { className: 'mx-view-header' },
    h('div', { className: 'mx-view-head-left' },
      h('h1', { className: 'mx-title' }, 'Tools'),
      h('div', { className: 'mx-small' }, showMemory
        ? 'MCP servers, hierarchical skills and rules, sandboxed plugins, and project memory.'
        : 'MCP servers, hierarchical skills and rules, and sandboxed plugins.'),
    ),
  );

  const root = h('div', { className: 'mx-tools-view' },
    header,
    h('div', { className: 'mx-tools-shell' }, nav, pane),
  );
  container.replaceChildren(root);
  switchTab(activeTab);
}
