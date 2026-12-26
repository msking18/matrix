/**
 * @fileoverview Tests for `thinkingVerbosity` prompt directive and per-tool MCP Always Allow persistence.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applySettingsPatch, DEFAULT_MATRIX_SETTINGS } from '../src/server/registry/matrix-settings.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { ToolApprovalBroker } from '../src/server/turns/guards/tool-approval-broker.ts';
import { createToolAuthorizer } from '../src/server/turns/turn-runner-helpers.ts';

describe('thinkingVerbosity & MCP Always Allow', () => {
  it('validates thinkingVerbosity setting and injects concise vs verbose directive into system prompt', () => {
    assert.equal(DEFAULT_MATRIX_SETTINGS.thinkingVerbosity, 'concise');
    const verboseCfg = applySettingsPatch(DEFAULT_MATRIX_SETTINGS, { thinkingVerbosity: 'verbose' }, true);
    assert.equal(verboseCfg.thinkingVerbosity, 'verbose');

    const conciseSys = buildAgentMessages({ mode: 'quick_chat', prompt: 'hi', conversationId: 'c1' }, [], { toolsEnabled: true })
      .find((m) => m.role === 'system')?.content ?? '';
    assert.match(conciseSys, /Reasoning style \(Concise\)/);

    const verboseSys = buildAgentMessages({ mode: 'quick_chat', prompt: 'hi', conversationId: 'c1' }, [], { toolsEnabled: true, thinkingVerbosity: 'verbose' })
      .find((m) => m.role === 'system')?.content ?? '';
    assert.match(verboseSys, /Reasoning style \(Verbose\)/);
  });

  it('persists MCP Always Allow per serverId::toolName across calls while still prompting on different tools or hash drift', async () => {
    const broker = new ToolApprovalBroker();
    const approvedMcpTools = new Set<string>();
    const prompts: string[] = [];
    const authorize = createToolAuthorizer({
      runId: 'r1',
      nodeId: 'n1',
      workspaceDir: process.cwd(),
      approvalBroker: broker,
      signal: new AbortController().signal,
      approvedMcpTools,
      emitStatus: (ev) => {
        if (ev.state === 'TOOL_APPROVAL_REQUIRED') {
          prompts.push(String(ev.targetPreview || ''));
          broker.resolveApproval(String(ev.approvalId), { approved: true, alwaysAllow: true });
        }
      },
    });

    const navCall = { id: 'c1', name: 'call_mcp_tool', arguments: { serverId: 'chrome-devtools-mcp', toolName: 'navigate_page' } };
    const navMeta = { mcpApprovalRequired: true, serverId: 'chrome-devtools-mcp', toolName: 'navigate_page', targetPreview: 'chrome-devtools-mcp::navigate_page' };
    assert.equal((await authorize('codeExec', navCall, navMeta)).allowed, true);
    assert.equal(prompts.length, 1);

    // Second call to same serverId::toolName auto-approves without prompting
    assert.equal((await authorize('codeExec', navCall, navMeta)).allowed, true);
    assert.equal(prompts.length, 1);

    // Different tool on same server still prompts
    const evalCall = { id: 'c2', name: 'call_mcp_tool', arguments: { serverId: 'chrome-devtools-mcp', toolName: 'evaluate_script' } };
    const evalMeta = { mcpApprovalRequired: true, serverId: 'chrome-devtools-mcp', toolName: 'evaluate_script', targetPreview: 'chrome-devtools-mcp::evaluate_script' };
    assert.equal((await authorize('codeExec', evalCall, evalMeta)).allowed, true);
    assert.equal(prompts.length, 2);

    // Hash drift re-approval is never bypassed by Always Allow
    const driftMeta = { mcpApprovalRequired: true, serverId: 'chrome-devtools-mcp', toolName: 'navigate_page', targetPreview: 'chrome-devtools-mcp::navigate_page [HASH DRIFT - RE-APPROVE]' };
    assert.equal((await authorize('codeExec', navCall, driftMeta)).allowed, true);
    assert.equal(prompts.length, 3);
  });
});
