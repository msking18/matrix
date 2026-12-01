/** @fileoverview Customizations hub tabs: MCP Registry panel, Skills/Rules CRUD, and Dual-Scope Memory Inspector. */
import { renderMcpRegistryPanel } from './mcp-registry-panel.js';
import { renderMemoryInspector } from './memory-inspector.js';
import { renderSkillsAndRulesTab } from './customizations-skills-rules.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
};

/** Renders the requested customizations tab (`'mcp'`, `'skills'`, or `'memory'`) inside `host`. */
export async function renderCustomizationsTab(host, tabId, ctx) {
  const render = async (force = false) => {
    try {
      const ws = ctx?.state?.workspaceDir || '';
      if (force && ctx?.state) {
        ctx.state.customizations = null;
        ctx.state.mcpServers = null;
      }
      let catalog = !force && ctx?.state?.customizations && ctx?.state?.customizationsWorkspace === ws
        ? ctx.state.customizations
        : null;
      if (!catalog) {
        catalog = await ctx.invokeIpc('customizations:getCatalog');
        if (ctx?.state) {
          ctx.state.customizations = catalog;
          ctx.state.customizationsWorkspace = ws;
          ctx.state.mcpServers = catalog?.mcpServers || [];
          ctx.state.skills = catalog?.skills || [];
        }
      }
      const onRescan = async () => {
        if (ctx?.state) { ctx.state.customizations = null; ctx.state.mcpServers = null; }
        await render(true);
        ctx.showToast?.('Customizations catalog rescanned');
      };
      if (tabId === 'mcp') renderMcpRegistryPanel(host, catalog?.mcpServers || [], ctx, render, onRescan);
      else if (tabId === 'skills') renderSkillsAndRulesTab(host, catalog, ctx, render, onRescan);
      else await renderMemoryInspector(host, ctx, onRescan);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      host.replaceChildren(el('div', 'empty-state', `Failed to load customizations: ${msg}`));
      ctx.showToast?.(msg, 'error');
    }
  };
  await render(false);
}
