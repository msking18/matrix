/** @fileoverview Global workspace switcher, new feature epic modal, and settings/governor drawer. */
import { attachBrowseButton } from './folder-picker-modal.js';

const FEATURE_PROVIDERS = ['anthropic', 'gemini', 'openai', 'openrouter', 'groq', 'deepseek', 'xai', 'mistral', 'together', 'cerebras', 'ollama'];
const ALL_PROVIDERS = [...FEATURE_PROVIDERS, 'lm-studio', 'llama-cpp', 'vllm'];
const DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-4-5', gemini: 'gemini-2.5-pro', openai: 'gpt-4.1', openrouter: 'anthropic/claude-sonnet-4',
  groq: 'llama-3.3-70b-versatile', deepseek: 'deepseek-chat', xai: 'grok-3', mistral: 'codestral-latest',
  together: 'Qwen/Qwen2.5-Coder-32B-Instruct', cerebras: 'llama-3.3-70b', ollama: 'qwen2.5-coder:14b',
  'lm-studio': 'local-model', 'llama-cpp': 'local-model', vllm: 'local-model',
};
let activeClose = null;

const el = (tag, cls, text, props) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: String(text) } : {}, props || {});
export const field = (label, ctrl) => { const w = el('div'); w.append(el('label', 'field-label', label), ctrl); return w; };
export const mkIn = (type, cls, props) => el('input', cls, null, { type, ...props });
const mkSel = (opts, val) => { const s = el('select', 'select'); for (const [v, l] of opts) s.appendChild(el('option', null, l, { value: v })); if (val !== undefined) s.value = val; return s; };
const mkCheck = (label, checked) => { const row = el('label', 'toggle-row'); const cb = mkIn('checkbox', null, { checked: Boolean(checked) }); row.append(el('span', null, label), cb); return { row, cb }; };
export const modalActions = (label, close) => {
  const [submitBtn, cancelBtn, actions] = [el('button', 'btn btn-primary', label, { type: 'submit' }), el('button', 'btn btn-ghost', 'Cancel', { type: 'button' }), el('div', 'modal-actions')];
  cancelBtn.addEventListener('click', close);
  actions.append(cancelBtn, submitBtn);
  return { actions, submitBtn };
};
export const runSubmit = async (ctx, btn, fn) => {
  btn.disabled = true;
  try { await fn(); } catch (err) { ctx?.showToast?.(err instanceof Error ? err.message : String(err), 'error'); btn.disabled = false; }
};

export function mountModal(title, isDrawer, renderBody) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (activeClose) activeClose();
  const bd = el('div', isDrawer ? 'modal-backdrop is-drawer' : 'modal-backdrop');
  const dlg = el('div', isDrawer ? 'modal-drawer' : 'modal-dialog', null, { role: 'dialog', tabIndex: -1 });
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-labelledby', 'matrix-modal-title');
  const closeBtn = el('button', 'modal-close', '×', { type: 'button' });
  closeBtn.setAttribute('aria-label', 'Close');
  const [head, body] = [el('div', 'modal-head'), el('div', 'modal-body')];
  head.append(el('h3', null, title, { id: 'matrix-modal-title' }), closeBtn);
  dlg.append(head, body); bd.appendChild(dlg);
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const close = () => { window.removeEventListener('keydown', onKey); if (activeClose === close) activeClose = null; bd.remove(); };
  activeClose = close;
  closeBtn.addEventListener('click', close);
  bd.addEventListener('click', (ev) => { if (ev.target === bd) close(); });
  window.addEventListener('keydown', onKey);
  root.replaceChildren(bd);
  renderBody(body, close);
  (body.querySelector('input, select, textarea') || dlg).focus();
}

function syncWorkspaceDom(ctx, data) {
  if (!data) return;
  if (ctx?.applyWorkspaceContext) { ctx.applyWorkspaceContext(data); return; }
  if (ctx?.state) Object.assign(ctx.state, { workspaceDir: data.workspaceDir, workspaceName: data.workspaceName, vcsKind: data.vcsKind, recentWorkspaces: data.recentWorkspaces, workspaceFiles: data.workspaceFiles, settings: data.settings });
  const [wb, vb] = [document.getElementById('workspace-badge'), document.getElementById('vcs-badge')];
  if (wb) { wb.textContent = data.workspaceName || data.workspaceDir; wb.title = data.workspaceDir || ''; }
  if (vb) vb.textContent = data.vcsKind || 'git';
}

/** Opens the Workspace Switcher modal for inspecting files and switching active project paths. */
export async function openWorkspaceSwitcherModal(ctx) {
  const info = (await ctx.invokeIpc('workspace:getContext').catch(() => null)) || ctx.state || {};
  syncWorkspaceDom(ctx, info);
  mountModal('Switch Workspace / Project', false, (body, close) => {
    const files = Array.isArray(info.workspaceFiles) ? info.workspaceFiles : [];
    const [summary, head] = [el('div', 'card'), el('div', 'card-header')];
    head.append(el('span', 'badge', info.vcsKind || 'git'), el('span', 'mono muted', `${files.length} indexed files`));
    const pathLbl = el('div', 'mono secondary', info.workspaceDir || 'No workspace loaded');
    pathLbl.style.wordBreak = 'break-all';
    summary.append(head, pathLbl);

    const form = el('form', 'view-stack');
    const pathIn = mkIn('text', 'input mono', { value: info.workspaceDir || '', placeholder: 'D:\\Projects\\my-app or /workspace/app', required: true });
    const { actions, submitBtn } = modalActions('Switch Project', close);
    const switchTo = (dir) => {
      const trimmed = String(dir || '').trim();
      if (!trimmed) return;
      void runSubmit(ctx, submitBtn, async () => {
        if (typeof ctx.switchWorkspace === 'function') {
          await ctx.switchWorkspace(trimmed);
          ctx.showToast?.(`Opened project ${trimmed}`); close();
          return;
        }
        const next = await ctx.invokeIpc('workspace:switchProject', { workspaceDir: trimmed });
        syncWorkspaceDom(ctx, next);
        await ctx.refreshWorkspaceHealth?.(); await ctx.switchView?.(ctx.state?.activeView || 'dag');
        ctx.showToast?.(`Switched workspace to ${next.workspaceName || next.workspaceDir}`); close();
      });
    };
    form.append(field('Local Workspace Path', attachBrowseButton(ctx, pathIn, { title: 'Select Local Workspace Folder' })), actions);
    form.addEventListener('submit', (ev) => { ev.preventDefault(); switchTo(pathIn.value); });

    const list = el('div', 'recent-list');
    const recents = Array.isArray(info.recentWorkspaces) ? info.recentWorkspaces : [];
    if (recents.length === 0) list.append(el('div', 'muted', 'No recent workspaces recorded.'));
    for (const dir of recents) {
      const btn = el('button', 'recent-item', dir, { type: 'button', title: dir });
      btn.addEventListener('click', () => { pathIn.value = dir; switchTo(dir); });
      list.appendChild(btn);
    }
    body.append(summary, form, field('Recent Workspaces', list));
  });
}

/** Opens the Full-View Settings screen (`Ctrl+,`). */
export async function openSettingsDrawer(ctx) {
  if (typeof ctx?.switchView === 'function') {
    await ctx.switchView('settings');
  }
}

export { openPromoteProjectModal } from './promote-project-modal.js';
