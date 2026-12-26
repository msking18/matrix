/**
 * @fileoverview Compatibility Automations pane delegating to the first-class `openAutomationsModal` (`ADR D14`).
 */
import { mk } from './dag-workbench-drawer.js';
import { openAutomationsModal } from '../automations/automations-modal.js';

/**
 * Builds a compact compatibility Automations pane that opens the workspace Automations modal.
 * @param {Record<string, any> | null | undefined} node Target DAG node.
 * @param {Record<string, any>} ctx Shell context.
 * @param {(() => Promise<void> | void) | undefined} onMutated Callback after automation mutation.
 * @returns {HTMLElement} Pane element.
 */
export function buildAutomationsPane(node, ctx, onMutated) {
  const pane = mk('div', 'card', null, { display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px' });
  pane.append(
    mk('div', 'muted', 'Automations & sub-agent macros now open in the full Workspace Automations modal.', { fontSize: '12px' }),
    mk('button', 'btn btn-sm btn-primary', 'Open Automations', { alignSelf: 'flex-start' }, {
      type: 'button',
      onclick: () => openAutomationsModal(ctx, node?.id, onMutated),
    }),
  );
  return pane;
}
