/** @fileoverview Read-only footer banner with Fork-to-Continue action for imported read-only DAG nodes. */

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};

/**
 * Builds the read-only conversation footer banner with a `Fork to Continue ⑂` action
 * that creates a writable child node via `conversation:forkNode` and navigates into it.
 * @param {{ node: Record<string, any>; ctx: Record<string, any> }} opts Banner configuration.
 * @returns {{ el: HTMLElement }}
 */
export function buildReadOnlyBanner({ node, ctx }) {
  const source = node?.data?.source || 'external';
  const bar = mk('div', 'harness-composer', null, { role: 'region', 'aria-label': 'Read-only imported conversation' }, {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px',
    borderColor: 'var(--mx-line-strong)', background: 'var(--mx-panel)',
  });

  const info = mk('div', null, null, null, { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: '0' });
  info.append(
    mk('span', 'badge badge-gold mono', 'READ-ONLY'),
    mk('span', 'secondary', `Imported read-only conversation (${source}). Fork to continue chatting in Matrix.`, null, { fontSize: '12px' }),
  );

  const forkBtn = mk('button', 'btn btn-primary', 'Fork to Continue ⑂', { type: 'button', title: 'Create a writable child node seeded with this conversation context' });
  forkBtn.addEventListener('click', async () => {
    if (forkBtn.disabled) return;
    forkBtn.disabled = true;
    try {
      const res = await ctx.invokeIpc('conversation:forkNode', {
        sourceNodeId: node.id,
      });
      const nextId = res?.node?.id;
      if (!nextId) throw new Error('Fork did not return a writable child node.');
      ctx?.showToast?.(`Forked writable branch "${res.node.title || nextId}"`);
      await ctx?.openNodeHarness?.(nextId, res.node.title);
    } catch (err) {
      ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error');
      if (forkBtn.isConnected) forkBtn.disabled = false;
    }
  });

  bar.append(info, forkBtn);
  return { el: bar };
}
