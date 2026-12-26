/** @fileoverview Paginated lossless Swarm artifact viewer modal via `swarm:getArtifact`. */
import { mountModal } from '../modals/workspace-modals.js';

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('aria-') || k.startsWith('data-')) n.setAttribute(k, String(v));
    else n[k] = v;
  }
  if (css) Object.assign(n.style, css);
  return n;
};

/** Opens a modal displaying paginated lossless slices of a stored Swarm/agent artifact. */
export function openSwarmArtifactModal({ ctx, artifactId, title } = {}) {
  const id = String(artifactId || '').trim();
  if (!id || !ctx?.invokeIpc) return;

  mountModal(title || `Artifact: ${id.slice(0, 12)}`, false, (body, close) => {
    const dlg = body.closest?.('.modal-dialog');
    if (dlg) dlg.style.width = 'min(820px, 94vw)';

    let accText = '';
    let totalChars = 0;
    let nextOffset = null;
    let sha256 = '';
    let kind = 'output';
    let busy = false;
    let loadError = '';

    const metaRow = mk('div', 'swarm-art-meta');
    const kindBadge = mk('span', 'badge badge-gemini mono', 'output');
    const charsBadge = mk('span', 'badge badge-gold mono', 'Loading...');
    const shaBadge = mk('span', 'badge mono swarm-art-sha', 'sha256: --');
    metaRow.append(kindBadge, charsBadge, shaBadge);

    const pre = mk('pre', 'swarm-artifact-pre mono', 'Loading artifact...');
    const statusLine = mk('div', 'muted mono', '', null, { fontSize: '10.5px' });

    const moreBtn = mk('button', 'btn btn-xs btn-primary', 'Load More', { type: 'button', 'data-action': 'load-more' });
    const allBtn = mk('button', 'btn btn-xs', 'Load All', { type: 'button', 'data-action': 'load-all' });
    const copyBtn = mk('button', 'btn btn-xs btn-ghost', 'Copy', { type: 'button', 'data-action': 'copy' });
    const closeBtn = mk('button', 'btn btn-xs btn-ghost', 'Close', { type: 'button' });
    closeBtn.addEventListener('click', close);

    const syncUi = () => {
      kindBadge.textContent = kind;
      charsBadge.textContent = `${accText.length} / ${totalChars} chars`;
      shaBadge.textContent = sha256 ? `sha256: ${sha256}` : 'sha256: --';
      if (accText || !loadError) pre.textContent = accText;
      const hasMore = nextOffset !== null && nextOffset !== undefined;
      moreBtn.hidden = !hasMore;
      allBtn.hidden = !hasMore;
      moreBtn.disabled = busy || !hasMore;
      allBtn.disabled = busy || !hasMore;
      statusLine.textContent = loadError || (hasMore ? `Loaded ${accText.length} of ${totalChars} chars (next offset: ${nextOffset})` : `Complete (${totalChars} chars)`);
    };

    const loadSlice = async (offset) => {
      loadError = '';
      const res = await ctx.invokeIpc('swarm:getArtifact', { artifactId: id, offset });
      if (!res || res.ok === false) throw new Error('Artifact not found or unavailable.');
      kind = String(res.kind || kind);
      totalChars = Number(res.totalChars ?? accText.length);
      sha256 = String(res.sha256 || sha256);
      const slice = String(res.content ?? '');
      accText = offset === 0 ? slice : accText + slice;
      nextOffset = res.nextOffset ?? null;
      syncUi();
    };

    const runPaged = async (all) => {
      if (busy) return;
      busy = true;
      syncUi();
      try {
        if (all) {
          let guard = 0;
          while (nextOffset !== null && nextOffset !== undefined && guard < 200) {
            const prev = nextOffset;
            await loadSlice(nextOffset);
            if (nextOffset === prev) break;
            guard += 1;
          }
        } else if (nextOffset !== null && nextOffset !== undefined) {
          await loadSlice(nextOffset);
        }
      } catch (err) {
        loadError = err instanceof Error ? err.message : String(err);
        ctx?.showToast?.(loadError, 'error');
      } finally {
        busy = false;
        syncUi();
      }
    };

    moreBtn.addEventListener('click', () => { void runPaged(false); });
    allBtn.addEventListener('click', () => { void runPaged(true); });
    copyBtn.addEventListener('click', async () => {
      try { await navigator?.clipboard?.writeText(accText); ctx?.showToast?.('Artifact copied'); }
      catch { ctx?.showToast?.('Clipboard unavailable', 'error'); }
    });

    const actions = mk('div', 'modal-actions swarm-art-actions');
    actions.append(moreBtn, allBtn, copyBtn, closeBtn);
    body.append(metaRow, pre, statusLine, actions);

    busy = true;
    void loadSlice(0).catch((err) => {
      accText = '';
      loadError = err instanceof Error ? err.message : String(err);
      pre.textContent = loadError;
    }).finally(() => {
      busy = false;
      syncUi();
    });
  });
}
