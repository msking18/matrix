/** @fileoverview Promote Quick Chat Conversation to Workspace Project modal (ADR D14). */
import { attachBrowseButton } from './folder-picker-modal.js';
import { field, mkIn, modalActions, mountModal, runSubmit } from './workspace-modals.js';

const el = (tag, cls, text, props, style) => {
  const node = Object.assign(document.createElement(tag), props || {});
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  if (style) Object.assign(node.style, style);
  return node;
};

const toSlug = (title) => String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'promoted-project';

/** Opens the Promote-to-Project modal migrating an quick chat chat into a workspace DAG node. */
export function openPromoteProjectModal(ctx, conversation, onPromoted) {
  if (!conversation?.id) return;
  mountModal('Promote Chat to Project', false, (body, close) => {
    let mode = 'NEW';
    const summary = el('div', 'card');
    const sumHead = el('div', 'card-header', null, null, { marginBottom: '4px' });
    sumHead.append(
      el('span', 'card-title', conversation.title || 'Quick Chat'),
      el('span', 'badge badge-gold mono', `${conversation.provider} / ${conversation.modelId}`),
    );
    summary.append(
      sumHead,
      el('div', 'mono muted', `${Number(conversation.totalTokens ?? 0).toLocaleString()} tokens · $${Number(conversation.totalCostUsd ?? 0).toFixed(4)}`, null, { fontSize: '11px' }),
    );

    const form = el('form', 'view-stack', null, null, { minHeight: '0' });
    const modeBar = el('div', 'subtab-bar');
    const newTab = el('button', 'subtab-btn is-active', 'Create New Folder', { type: 'button' });
    const localTab = el('button', 'subtab-btn', 'Attach Existing Folder', { type: 'button' });
    modeBar.append(newTab, localTab);

    const defDir = ctx?.state?.workspaceDir || '';
    const parentIn = mkIn('text', 'input mono', { value: defDir, placeholder: 'D:\\Projects or /workspace', required: true });
    const nameIn = mkIn('text', 'input mono', { value: toSlug(conversation.title), placeholder: 'my-promoted-project', required: true });
    const gitCb = mkIn('checkbox', null, { checked: true });
    const gitRow = el('label', 'toggle-row', null, null, { cursor: 'pointer' });
    gitRow.append(el('span', null, 'Initialize Git Repository (git init)'), gitCb);
    const newBox = el('div', 'view-stack', null, null, { minHeight: '0', display: 'flex' });
    newBox.append(field('Parent Directory', attachBrowseButton(ctx, parentIn, { title: 'Select Parent Directory' })), field('Folder Name', nameIn), gitRow);

    const localIn = mkIn('text', 'input mono', { value: defDir, placeholder: 'D:\\Projects\\existing-app', required: false, disabled: true });
    const localBox = el('div', 'view-stack', null, { hidden: true }, { minHeight: '0', display: 'none' });
    localBox.append(field('Existing Project Folder', attachBrowseButton(ctx, localIn, { title: 'Select Existing Project Folder' })));

    const setMode = (next) => {
      mode = next;
      const isNew = mode === 'NEW';
      newTab.classList.toggle('is-active', isNew);
      localTab.classList.toggle('is-active', !isNew);
      newBox.hidden = !isNew;
      newBox.style.display = isNew ? 'flex' : 'none';
      localBox.hidden = isNew;
      localBox.style.display = isNew ? 'none' : 'flex';
      parentIn.required = isNew; parentIn.disabled = !isNew;
      nameIn.required = isNew; nameIn.disabled = !isNew;
      localIn.required = !isNew; localIn.disabled = isNew;
    };
    newTab.addEventListener('click', () => setMode('NEW'));
    localTab.addEventListener('click', () => setMode('LOCAL'));

    const titleIn = mkIn('text', 'input', { value: conversation.title || '', placeholder: 'Conversation Title', required: true });
    const { actions, submitBtn } = modalActions('Promote & Open Graph →', close);
    form.append(modeBar, newBox, localBox, field('Conversation Title', titleIn), actions);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const targetPath = (mode === 'NEW' ? parentIn.value : localIn.value).trim();
      const folderName = nameIn.value.trim();
      const title = titleIn.value.trim() || conversation.title;
      if (!targetPath || (mode === 'NEW' && !folderName)) return;
      void runSubmit(ctx, submitBtn, async () => {
        const payload = mode === 'NEW'
          ? { conversationId: conversation.id, mode: 'NEW', path: targetPath, name: folderName, createSubfolder: true, initGit: gitCb.checked, title }
          : { conversationId: conversation.id, mode: 'LOCAL', path: targetPath, title };
        const res = await ctx.invokeIpc('quickChat:promoteToProject', payload);
        ctx.applyWorkspaceContext?.(res.workspace);
        await Promise.allSettled([ctx.refreshWorkspaceHealth?.(), ctx.refreshQuickChats?.()]);
        close();
        ctx.showToast?.(`Promoted "${conversation.title}" (${res.migratedTurns} turns migrated)`);
        if (ctx.jumpToDagNode) ctx.jumpToDagNode(res.nodeId);
        else if (onPromoted) await onPromoted(res);
      });
    });

    body.append(summary, form);
  });
}
