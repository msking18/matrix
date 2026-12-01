/** @fileoverview Floating multi-select action bar for visual DAG node grouping & ungrouping. */
import { buildColorPillPicker } from './dag-color-picker.js';

const mk = (tag, cls, text, props, css) => {
  const n = Object.assign(document.createElement(tag), props || {});
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (css) Object.assign(n.style, css);
  return n;
};

/** Builds a floating selection bar for grouping/ungrouping multi-selected DAG nodes. */
export function buildDagSelectionBar({ ctx, uiState, getNodes, onRefresh, onClear }) {
  const bar = mk('div', 'dag-selection-bar', null, null, {
    position: 'absolute', left: '50%', bottom: '16px', transform: 'translateX(-50%)', zIndex: '25',
    display: 'none', alignItems: 'center', gap: '8px', padding: '6px 10px', borderRadius: '999px',
    background: 'rgba(18, 16, 14, 0.96)', border: '1px solid rgba(245, 158, 11, 0.45)',
    boxShadow: '0 10px 28px rgba(0,0,0,0.65)', backdropFilter: 'blur(16px)',
  });

  const countEl = mk('span', 'badge badge-gold mono', '0 selected');
  const colorPicker = buildColorPillPicker({ value: 'amber' });
  colorPicker.el.style.display = 'none';
  const nameIn = mk('input', 'input mono', null, { type: 'text', placeholder: 'New group name...', 'aria-label': 'New group name' }, { width: '140px', padding: '3px 8px', fontSize: '11px', display: 'none' });
  const groupBtn = mk('button', 'btn btn-xs btn-primary', 'Group Selected', { type: 'button' });
  const ungroupBtn = mk('button', 'btn btn-xs btn-ghost', 'Ungroup', { type: 'button' });
  const clearBtn = mk('button', 'btn btn-xs btn-ghost', '×', { type: 'button', title: 'Clear selection' });

  let naming = false;
  const setNaming = (on) => {
    naming = on;
    colorPicker.el.style.display = on ? 'inline-flex' : 'none';
    nameIn.style.display = on ? '' : 'none';
    groupBtn.textContent = on ? 'Create & Group' : 'Group Selected';
    if (on) { nameIn.value = ''; nameIn.focus(); }
  };

  const applyGroup = async () => {
    const ids = [...uiState.selectedIds];
    if (!ids.length) return;
    if (!naming) { setNaming(true); return; }
    const name = nameIn.value.trim() || `Group ${Math.floor(Math.random() * 90 + 10)}`;
    groupBtn.disabled = true;
    try {
      const color = colorPicker.getValue();
      const saved = await ctx.invokeIpc('conversation:upsertGroup', { name, color });
      if (saved?.id) {
        await Promise.all(ids.map((nodeId) => ctx.invokeIpc('conversation:updateNode', { nodeId, groupId: saved.id })));
        ctx?.showToast?.(`Grouped ${ids.length} node(s) into "${name}"`);
      }
      setNaming(false);
      await onRefresh?.();
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    finally { groupBtn.disabled = false; }
  };

  groupBtn.addEventListener('click', () => { void applyGroup(); });
  nameIn.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void applyGroup(); }
    else if (ev.key === 'Escape') setNaming(false);
  });

  ungroupBtn.addEventListener('click', async () => {
    const nodes = getNodes?.() || [];
    const ids = [...uiState.selectedIds].filter((id) => nodes.find((n) => n.id === id)?.data?.groupId);
    if (!ids.length) return;
    ungroupBtn.disabled = true;
    try {
      await Promise.all(ids.map((nodeId) => ctx.invokeIpc('conversation:updateNode', { nodeId, groupId: null })));
      ctx?.showToast?.(`Ungrouped ${ids.length} node(s)`);
      await onRefresh?.();
    } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
    finally { ungroupBtn.disabled = false; }
  });

  clearBtn.addEventListener('click', () => { setNaming(false); onClear?.(); });
  bar.append(countEl, nameIn, colorPicker.el, groupBtn, ungroupBtn, clearBtn);

  const sync = () => {
    const n = uiState.selectedIds.size;
    bar.style.display = n >= 1 ? 'flex' : 'none';
    if (n < 1) { setNaming(false); return; }
    countEl.textContent = `${n} selected`;
    const nodes = getNodes?.() || [];
    const hasGrouped = [...uiState.selectedIds].some((id) => Boolean(nodes.find((x) => x.id === id)?.data?.groupId));
    ungroupBtn.style.display = hasGrouped ? '' : 'none';
  };

  return { el: bar, sync };
}
