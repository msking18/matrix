/** @fileoverview Unit tests verifying historical replay does not auto-open browser pane or emit browser_idle. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStreamStatusEvent } from '../src/ui/components/harness/harness-stream-status.helper.js';

function createStubEnv() {
  const stepEvents: any[] = [];
  const noopEl = { style: {}, append() {}, textContent: '' };
  const ctx = {
    opts: { provider: 'gemini', modelId: 'gemini-2.5-pro' },
    trailOpts: { onStepEvent: (ev: any) => stepEvents.push(ev) },
    toolStack: noopEl,
    modelEl: noopEl,
    approvalsById: new Map(),
    subStepsById: new Map(),
  };
  return { stepEvents, ctx };
}

test('applyStreamStatusEvent ignores BROWSER_ACTION and BROWSER_FRAME during historical replay', () => {
  const { stepEvents, ctx } = createStubEnv();
  applyStreamStatusEvent({ state: 'BROWSER_ACTION', status: 'running', currentTool: 'navigate_page' }, ctx, { isReplay: true });
  applyStreamStatusEvent({ state: 'BROWSER_FRAME', status: 'idle' }, ctx, { isReplay: true });
  assert.equal(stepEvents.length, 0);

  applyStreamStatusEvent({ state: 'BROWSER_ACTION', status: 'running', currentTool: 'navigate_page' }, ctx, { isReplay: false });
  assert.equal(stepEvents.length, 1);
  assert.equal(stepEvents[0].kind, 'browser');
  assert.equal(stepEvents[0].payload.status, 'running');
});
