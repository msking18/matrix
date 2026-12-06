/** @fileoverview Tab renderers (Files, Sub-Agents, Tools & Handoff) for the right Node Harness Inspector. */
import { buildCognitiveHandoffCard } from './harness-handoff-card.js';
import { renderInspectorSwarmSection } from './inspector-swarm-panel.js';
export { renderInspectorFilesTab } from './harness-inspector-files.js';

const PROVIDERS = ['gemini', 'anthropic', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama', 'lm-studio', 'llama-cpp', 'vllm'];
const DEF_MODELS = { gemini: 'gemini-2.5-pro', anthropic: 'claude-sonnet-4-5', openai: 'gpt-4.1', openrouter: 'anthropic/claude-sonnet-4', groq: 'llama-3.3-70b-versatile', deepseek: 'deepseek-chat', xai: 'grok-3', mistral: 'codestral-latest', together: 'Qwen/Qwen2.5-Coder-32B-Instruct', cerebras: 'llama-3.3-70b', ollama: 'qwen2.5-coder:14b', 'lm-studio': 'local-model', 'llama-cpp': 'local-model', vllm: 'local-model' };
const ARENA_PRESETS = [
  { label: 'Gemini 2.5 Pro vs Claude Sonnet 4.5', contenders: [{ provider: 'gemini', modelId: 'gemini-2.5-pro' }, { provider: 'anthropic', modelId: 'claude-sonnet-4-5' }] },
  { label: 'Gemini 2.5 Pro vs Ollama Qwen 14B', contenders: [{ provider: 'gemini', modelId: 'gemini-2.5-pro' }, { provider: 'ollama', modelId: 'qwen2.5-coder:14b' }] },
];
const AST_BADGE = { AUTO_APPROVE: 'badge badge-openai', REQUIRE_ELEVATION: 'badge badge-gold', BLOCK: 'badge badge-danger' };

const mk = (tag, cls, text, props, css) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  if (props) for (const [k, v] of Object.entries(props)) { if (k.startsWith('aria-')) n.setAttribute(k, String(v)); else n[k] = v; }
  if (css) Object.assign(n.style, css);
  return n;
};
const addOpts = (sel, items, val) => {
  for (const [v, l] of items) sel.append(mk('option', null, l, { value: v }));
  if (val !== undefined && items.some(([v]) => v === val)) sel.value = val;
  return sel;
};
const runBtn = async (ctx, btn, fn) => {
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); }
  finally { if (btn?.isConnected) btn.disabled = false; }
};

/** Renders the Agents tab (Swarms + sub-agents from subagent:list and live updates). */
export function renderInspectorSubAgentsTab(host, { node, ctx, liveSubAgents, onRefresh, onSwarmsLoaded }) {
  const swarmWrap = mk('div', 'inspector-swarm-wrap', null, null, { display: 'flex', flexDirection: 'column', gap: '6px', flexShrink: '0' });
  const subWrap = mk('div', 'inspector-subagents-wrap', null, null, { display: 'flex', flexDirection: 'column', gap: '6px', flexShrink: '0' });
  const subHdr = mk('div', 'inspector-dir-hdr', 'Sub-Agents');
  subWrap.replaceChildren(subHdr, mk('div', 'muted mono', 'Loading sub-agents...', null, { fontSize: '11px' }));
  host.replaceChildren(swarmWrap, subWrap);
  renderInspectorSwarmSection(swarmWrap, { node, ctx, onRefresh, onSwarmsLoaded });
  void (async () => {
    let list = [];
    try {
      const api = typeof window !== 'undefined' ? window.matrixApi : null;
      const res = typeof api?.listSubagents === 'function'
        ? await api.listSubagents(node?.id, true)
        : await ctx.invokeIpc('subagent:list', { parentNodeId: node?.id, includeTerminal: true });
      list = Array.isArray(res) ? res : (Array.isArray(res?.subagents) ? res.subagents : (Array.isArray(res?.runs) ? res.runs : []));
    } catch { /* ignore list fetch errors */ }
    if (host.isConnected === false) return;

    const byId = new Map();
    const upsert = (s) => {
      const st = String(s?.status || 'RUNNING').toUpperCase();
      const key = s?.subagentId || s?.childNodeId || s?.runId;
      if (!key) return;
      if (s?.dismissed) { byId.delete(key); return; }
      const prev = byId.get(key) || {};
      byId.set(key, { ...prev, ...s, subagentId: s.subagentId || prev.subagentId, status: st, info: s.error || s.message || s.summary || prev.info || '' });
    };
    for (const s of list) upsert(s);
    for (const s of liveSubAgents || []) upsert(s);

    const items = [...byId.values()];
    if (!items.length) { subWrap.replaceChildren(subHdr, mk('div', 'muted mono', 'No active or recent sub-agents.', null, { fontSize: '11px' })); return; }

    const frag = document.createDocumentFragment();
    frag.append(subHdr);
    for (const item of items) {
      const card = mk('div', 'inspector-sub-card');
      const top = mk('div', null, null, null, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' });
      const st = item.reverted ? 'REVERTED' : item.status;
      const stCls = st === 'COMPLETED' ? 'badge badge-openai' : (st === 'FAILED' || st === 'ABORTED') ? 'badge badge-danger' : st === 'REVERTED' ? 'badge' : 'badge badge-gold';
      top.append(mk('span', 'badge badge-gemini', item.role || 'subagent'), mk('span', stCls, st));
      card.append(top, mk('div', 'mono muted', `${item.provider || '-'} / ${item.modelId || '-'}`, null, { fontSize: '10.5px' }));
      if (item.info) card.append(mk('div', null, item.info, null, { fontSize: '11px', color: (st === 'FAILED' || st === 'ABORTED') ? 'var(--danger, #f87171)' : 'var(--text-secondary)', wordBreak: 'break-word' }));
      const edCount = Array.isArray(item.editedFiles) ? item.editedFiles.length : 0;
      if (edCount > 0) card.append(mk('div', 'mono muted', `${edCount} edited file(s)`, null, { fontSize: '10.5px' }));
      if (item.subagentId) {
        const acts = mk('div', 'inspector-sub-actions');
        const addBtn = (lbl, cls, fn) => { const b = mk('button', `btn btn-xs ${cls}`.trim(), lbl, { type: 'button' }); b.addEventListener('click', () => fn(b)); acts.append(b); };
        addBtn('Open ⤢', 'btn-ghost', () => void ctx?.openNodeHarness?.(item.subagentId));
        if (st === 'RUNNING') {
          addBtn('Cancel', 'btn-danger', (b) => void runBtn(ctx, b, async () => { await ctx.invokeIpc('subagent:cancel', { subagentId: item.subagentId, revert: false }); ctx?.showToast?.('Sub-agent cancelled'); onRefresh?.(); }));
          addBtn('Cancel & Revert', 'btn-danger', (b) => void runBtn(ctx, b, async () => { const r = await ctx.invokeIpc('subagent:cancel', { subagentId: item.subagentId, revert: true }); ctx?.showToast?.(`Cancelled & reverted ${r?.restoredFiles?.length ?? 0} file(s)`); onRefresh?.(); }));
        } else {
          if (st === 'COMPLETED' && edCount > 0 && !item.reverted) addBtn('Revert ↩', '', (b) => void runBtn(ctx, b, async () => { const r = await ctx.invokeIpc('subagent:revert', { subagentId: item.subagentId }); ctx?.showToast?.(`Reverted ${r?.restoredFiles?.length ?? 0} file(s)`); onRefresh?.(); }));
          addBtn('Dismiss', 'btn-ghost', (b) => void runBtn(ctx, b, async () => {
            const api = typeof window !== 'undefined' ? window.matrixApi : null;
            if (typeof api?.subagentDismiss === 'function') await api.subagentDismiss(item.subagentId); else await ctx.invokeIpc('subagent:dismiss', { subagentId: item.subagentId });
            const idx = Array.isArray(liveSubAgents) ? liveSubAgents.findIndex((s) => (s.subagentId || s.childNodeId || s.runId) === item.subagentId) : -1;
            if (idx >= 0) liveSubAgents.splice(idx, 1);
            onRefresh?.();
          }));
        }
        card.append(acts);
      }
      frag.append(card);
    }
    subWrap.replaceChildren(frag);
  })();
}

/** Renders the Tools & Handoff tab with structured Cognitive Handoff card and collapsible tool accordions. */
export function renderInspectorToolsTab(host, { node, handoffMd, ctx, onReload }) {
  const d = node?.data || {};
  const hoWrap = buildCognitiveHandoffCard(handoffMd || d.cognitiveHandoffMd || '', ctx);

  const mkAcc = (title) => { const det = mk('details', 'inspector-acc'); det.append(mk('summary', null, title)); const b = mk('div', null, null, null, { padding: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }); det.append(b); return { det, body: b }; };

  const sb = mkAcc('Rollback & Sandbox');
  const cmdIn = mk('input', 'input mono', null, { type: 'text', value: 'git status', placeholder: 'Shell command...' });
  const byCb = mk('input', null, null, { type: 'checkbox' });
  const byLbl = mk('label', null, null, null, { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: 'var(--text-secondary)', cursor: 'pointer' });
  byLbl.append(byCb, mk('span', null, 'Bypass Sandbox'));
  const sbBadges = mk('div', null, null, null, { display: 'flex', gap: '6px', flexWrap: 'wrap' });
  const sbOut = mk('pre', 'wb-terminal-out', 'Ready.', null, { maxHeight: '110px' });
  const paintSb = (r) => { sbBadges.replaceChildren(mk('span', AST_BADGE[r.decision] || 'badge', r.decision || 'RESULT'), mk('span', 'mono muted', r.sandboxTier || '', null, { fontSize: '10px' })); sbOut.textContent = r.output || r.reason || ''; };
  const execBtn = mk('button', 'btn btn-xs btn-primary', 'Run', { type: 'button' });
  execBtn.addEventListener('click', () => { void runBtn(ctx, execBtn, async () => paintSb(await ctx.invokeIpc('sandbox:execCommand', { command: cmdIn.value, bypassSandbox: byCb.checked }))); });
  const rbBtn = mk('button', 'btn btn-xs btn-danger', 'Rollback Last Checkpoint', { type: 'button' });
  rbBtn.addEventListener('click', () => { void runBtn(ctx, rbBtn, async () => { const r = await ctx.invokeIpc('sandbox:rollbackCheckpoint', { nodeId: node.id }); paintSb({ decision: 'AUTO_APPROVE', sandboxTier: 'checkpoint', output: `Rolled back ${r.checkpointId}; reverted ${r.revertedSpans} span(s).` }); ctx?.showToast?.(`Rolled back ${r.checkpointId}`); ctx?.refreshTopTelemetry?.(); await onReload?.(); }); });
  const sbRow = mk('div', null, null, null, { display: 'flex', gap: '6px', flexWrap: 'wrap' }); sbRow.append(execBtn, rbBtn);
  sb.body.append(cmdIn, byLbl, sbRow, sbBadges, sbOut);

  const hs = mkAcc('Model Hot-Swap ⚡');
  const curP = PROVIDERS.includes(d.provider) ? d.provider : 'gemini';
  const pSel = addOpts(mk('select', 'select', null, { 'aria-label': 'Next provider' }), PROVIDERS.map((p) => [p, p]), curP);
  const mIn = mk('input', 'input mono', null, { type: 'text', value: DEF_MODELS[curP] || 'gemini-2.5-pro', placeholder: 'Next model ID' });
  pSel.addEventListener('change', () => { mIn.value = DEF_MODELS[pSel.value] || ''; });
  const rIn = mk('input', 'input', null, { type: 'text', value: 'Quota / latency hot-swap', placeholder: 'Handoff reason' });
  const tIn = mk('input', 'input', null, { type: 'text', value: 'Continue execution with cognitive handoff', placeholder: 'Next micro-task' });
  const hsBtn = mk('button', 'btn btn-xs btn-primary', 'Hot-Swap Model ⚡', { type: 'button' });
  hsBtn.addEventListener('click', () => { const nm = mIn.value.trim(); if (!nm) return; void runBtn(ctx, hsBtn, async () => { const r = await ctx.invokeIpc('dag:hotSwapNodeModel', { sourceNodeId: node.id, nextProvider: pSel.value, nextModelId: nm, reason: rIn.value.trim() || 'Model hot-swap', nextMicroTask: tIn.value.trim() || 'Continue execution' }); ctx?.showToast?.(`Hot-swapped to ${pSel.value}/${nm}`); ctx?.refreshTopTelemetry?.(); if (r?.newNodeId && ctx?.openNodeHarness) await ctx.openNodeHarness(r.newNodeId); else await onReload?.(); }); });
  hs.body.append(pSel, mIn, rIn, tIn, hsBtn);

  const fa = mkAcc('Fork Arena ⚔️');
  const av = Array.isArray(ctx?.state?.availableModels) && ctx.state.availableModels.length >= 2 ? ctx.state.availableModels : null;
  const presets = av ? [{ label: `${av[0].displayName || av[0].modelId} vs ${av[1].displayName || av[1].modelId}`, contenders: [{ provider: av[0].provider, modelId: av[0].modelId }, { provider: av[1].provider, modelId: av[1].modelId }] }] : ARENA_PRESETS;
  const prSel = addOpts(mk('select', 'select', null, { 'aria-label': 'Arena contender preset' }), presets.map((p, i) => [String(i), p.label]), '0');
  const fkBtn = mk('button', 'btn btn-xs', 'Fork Arena (2x Worktrees)', { type: 'button' });
  fkBtn.addEventListener('click', () => { const cs = (presets[Number(prSel.value) || 0] || presets[0]).contenders; void runBtn(ctx, fkBtn, async () => { const r = await ctx.invokeIpc('dag:forkArena', { parentNodeId: node.id, contenders: cs }); ctx?.showToast?.(`Forked ${r?.forkedNodeIds?.length || cs.length} arena worktree(s)`); ctx?.refreshTopTelemetry?.(); if (r?.forkedNodeIds?.[0] && ctx?.openNodeHarness) await ctx.openNodeHarness(r.forkedNodeIds[0]); else ctx?.jumpToDagNode?.(r?.forkedNodeIds?.[0] || node.id); }); });
  fa.body.append(prSel, fkBtn);

  host.replaceChildren(hoWrap, sb.det, hs.det, fa.det);
}
