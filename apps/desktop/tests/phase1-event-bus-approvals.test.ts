import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonEventBus } from '../src/server/daemon/daemon-event-bus.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';

test('DaemonEventBus routes wildcard topics and retains bounded replay', () => {
  const bus = new DaemonEventBus(3);
  const seen: string[] = [];
  const unsub = bus.subscribe(['approval.*', 'workspace.opened'], (e) => seen.push(e.topic));
  bus.publish({ topic: 'approval.required', source: 'broker', workspaceId: 'ws-1', payload: { id: 'a1' } });
  bus.publish({ topic: 'turn.started', source: 'runner', workspaceId: 'ws-1', payload: {} });
  bus.publish({ topic: 'workspace.opened', source: 'pool', workspaceId: 'ws-1', payload: {} });
  bus.publish({ topic: 'approval.resolved', source: 'broker', workspaceId: 'ws-1', payload: { id: 'a1' } });
  unsub();
  bus.publish({ topic: 'approval.required', source: 'broker', workspaceId: 'ws-1', payload: { id: 'a2' } });
  assert.deepEqual(seen, ['approval.required', 'workspace.opened', 'approval.resolved']);
  assert.equal(bus.recent(10).length, 3);
  assert.deepEqual(bus.recent(2, ['approval.*']).map((e) => e.topic), ['approval.resolved', 'approval.required']);
});

test('DaemonEventBus supports star subscription for all topics', () => {
  const bus = new DaemonEventBus();
  const all: string[] = [];
  const unsub = bus.subscribe('*', (e) => all.push(e.topic));
  const evt = bus.publish({ topic: 'daemon.started', source: 'daemon', payload: { pid: 123 } });
  unsub();
  assert.ok(evt.id.length > 0);
  assert.ok(!Number.isNaN(Date.parse(evt.timestamp)));
  assert.deepEqual(all, ['daemon.started']);
});

test('ToolApprovalBroker enforces atomic first-wins resolution across windows', async () => {
  const bus = new DaemonEventBus();
  const events: string[] = [];
  bus.subscribe(['approval.*'], (e) => events.push(e.topic));
  const broker = new ToolApprovalBroker(bus);
  const { approval, decision } = broker.requestApproval({
    workspaceId: 'ws-a',
    runId: 'r1',
    nodeId: 'n1',
    capability: 'fileWrite',
    toolName: 'edit_file',
    targetPreview: 'a.ts',
    conflictKind: 'file_lease',
    interactive: true,
  });
  assert.equal(approval.workspaceId, 'ws-a');
  assert.equal(approval.conflictKind, 'file_lease');
  assert.equal(broker.listPending('ws-a').length, 1);
  assert.equal(broker.listPending('ws-b').length, 0);

  const first = broker.resolveApprovalAtomic(approval.approvalId, { approved: true, action: 'proceed' });
  const second = broker.resolveApprovalAtomic(approval.approvalId, { approved: false, action: 'deny' });
  assert.equal(first.resolved, true);
  assert.equal(first.approval?.approvalId, approval.approvalId);
  assert.equal(second.resolved, false);
  assert.equal(second.approval, null);
  const resolved = await decision;
  assert.equal(resolved.approved, true);
  assert.equal(resolved.action, 'proceed');
  assert.deepEqual(events, ['approval.required', 'approval.resolved']);
});

test('ToolApprovalBroker unattended (interactive: false) enforces fail-closed timeout', async () => {
  const bus = new DaemonEventBus();
  const topics: string[] = [];
  bus.subscribe(['approval.*'], (e) => topics.push(e.topic));
  const broker = new ToolApprovalBroker(bus);
  const { approval, decision } = broker.requestApproval({
    workspaceId: 'ws-unattended',
    runId: 'r2',
    nodeId: 'n2',
    capability: 'terminalExec',
    toolName: 'run_shell',
    targetPreview: 'npm test',
    interactive: false,
    timeoutMs: 25,
  });
  const result = await decision;
  assert.equal(result.approved, false);
  assert.match(result.reason ?? '', /timed out/i);
  assert.equal(broker.listPending('ws-unattended').length, 0);
  assert.equal(broker.resolveApprovalAtomic(approval.approvalId, { approved: true }).resolved, false);
  assert.deepEqual(topics, ['approval.required', 'approval.resolved']);
});

test('ToolApprovalBroker preserves legacy resolveApproval wrapper and rejectAll cleanup', async () => {
  const broker = new ToolApprovalBroker();
  const req1 = broker.requestApproval({
    workspaceId: 'ws-1', runId: 'r1', nodeId: 'n1', capability: 'fileRead', toolName: 'read_file', targetPreview: 'x.ts', interactive: true,
  });
  const req2 = broker.requestApproval({
    workspaceId: 'ws-2', runId: 'r2', nodeId: 'n2', capability: 'fileRead', toolName: 'read_file', targetPreview: 'y.ts', interactive: true,
  });
  assert.equal(broker.listPending().length, 2);
  const legacy = broker.resolveApproval(req1.approval.approvalId, { approved: true });
  assert.equal(legacy?.approvalId, req1.approval.approvalId);
  assert.equal((await req1.decision).approved, true);
  broker.rejectAll();
  assert.equal((await req2.decision).approved, false);
  assert.equal(broker.listPending().length, 0);
});
