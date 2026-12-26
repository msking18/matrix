/**
 * @fileoverview TDD tests for Final Architect Review fixes: authoritative global.db workspace_trust,
 * default approvalPolicy 'ask-all', HTTP closeEntry diagnostics order, headless globalVault,
 * detectInlineSecretKeys ${vault:...} alignment, and get_mcp_prompt codeExec capability.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { McpRegistryService } from '../src/server/customizations/mcp-registry-service.ts';
import { isWorkspaceMcpTrusted } from '../src/server/customizations/mcp-execution.helper.ts';
import { buildRecord } from '../src/server/customizations/mcp-registry.helper.ts';
import { buildUpsertStoredEntry } from '../src/server/customizations/mcp-pool-routing.helper.ts';
import { detectInlineSecretKeys, importSelectedMcpServers } from '../src/server/customizations/mcp-import-wizard.helper.ts';
import { McpDiagnosticsService } from '../src/server/customizations/mcp-diagnostics.helper.ts';
import { McpHttpSessionPool } from '../src/server/customizations/mcp-http-pool.helper.ts';
import { resolveMcpToolApprovalDecision } from '../src/server/turns/guards/mcp-approval-policy.helper.ts';
import { mapToolToCapability } from '../src/server/turns/guards/tool-approval-broker.ts';
import { createHeadlessMatrixRuntime } from '../../../packages/agent-runtime/src/headless-runtime.ts';

const safeRm = (d: string) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } };

describe('Final Architect Review Targeted Fixes', () => {
  it('1. unifies global.db workspace_trust for all workspace transports and listDetailed()', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-trust-unify-'));
    const ws = join(root, 'ws'), home = join(root, 'home');
    mkdirSync(ws, { recursive: true }); mkdirSync(join(home, '.matrix'), { recursive: true });
    const gReg = new GlobalRegistryService({ globalDbPath: join(root, 'global.db'), masterPassphrase: 'p' });
    const mcp = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath: join(home, '.matrix', 'mcp.json'), globalVault: gReg.vault });
    try {
      mcp.upsertServer({ scope: 'workspace', serverId: 'ws-stdio', transport: 'stdio', mode: 'lazy', command: 'node' });
      mcp.upsertServer({ scope: 'workspace', serverId: 'ws-sse', transport: 'sse', mode: 'lazy', url: 'https://a.example/sse' });
      mcp.upsertServer({ scope: 'workspace', serverId: 'ws-http', transport: 'streamable-http', mode: 'lazy', url: 'https://a.example/mcp' });
      mcp.upsertServer({ scope: 'global', serverId: 'g-http', transport: 'streamable-http', mode: 'lazy', url: 'https://g.example/mcp' });

      const spoofOverlay = { trustedWorkspaceMcpServers: ['ws-stdio', 'ws-sse', 'ws-http'] };
      const untrustedList = mcp.listDetailed(spoofOverlay);
      assert.equal(untrustedList.find((s) => s.serverId === 'ws-stdio')?.trusted, false);
      assert.equal(untrustedList.find((s) => s.serverId === 'ws-sse')?.trusted, false);
      assert.equal(untrustedList.find((s) => s.serverId === 'ws-http')?.trusted, false);
      assert.equal(untrustedList.find((s) => s.serverId === 'g-http')?.trusted, true);

      const spoofOpts = {
        vaultSecrets: gReg.vault.secrets, workspaceDir: ws,
        trustWorkspaceServer: true, workspaceTrusted: true, trustedWorkspaceServers: ['ws-stdio', 'ws-sse', 'ws-http'],
      };
      for (const [id, tr] of [['ws-stdio', 'stdio'], ['ws-sse', 'sse'], ['ws-http', 'streamable-http']] as const) {
        const rec = buildRecord(id, 'workspace', { transport: tr, mode: 'lazy' });
        assert.equal(isWorkspaceMcpTrusted(rec, spoofOpts), false);
      }

      gReg.vault.secrets.setWorkspaceTrusted(ws, true);
      const trustedList = mcp.listDetailed();
      assert.equal(trustedList.find((s) => s.serverId === 'ws-stdio')?.trusted, true);
      assert.equal(trustedList.find((s) => s.serverId === 'ws-sse')?.trusted, true);
      assert.equal(trustedList.find((s) => s.serverId === 'ws-http')?.trusted, true);
      for (const [id, tr] of [['ws-stdio', 'stdio'], ['ws-sse', 'sse'], ['ws-http', 'streamable-http']] as const) {
        const rec = buildRecord(id, 'workspace', { transport: tr, mode: 'lazy' });
        assert.equal(isWorkspaceMcpTrusted(rec, { vaultSecrets: gReg.vault.secrets, workspaceDir: ws }), true);
      }

      const legacyHttp = buildRecord('leg-http', 'workspace', { transport: 'streamable-http', mode: 'lazy' });
      const legacyStdio = buildRecord('leg-stdio', 'workspace', { transport: 'stdio', mode: 'lazy' });
      assert.equal(isWorkspaceMcpTrusted(legacyHttp), true);
      assert.equal(isWorkspaceMcpTrusted(legacyStdio), false);
      assert.equal(isWorkspaceMcpTrusted(legacyStdio, { workspaceTrusted: true }), true);
      assert.equal(isWorkspaceMcpTrusted(legacyStdio, { trustedWorkspaceServers: ['leg-stdio'] }), true);
    } finally { mcp.dispose(); gReg.close(); safeRm(root); }
  });

  it('2. defaults approvalPolicy to ask-all across buildUpsertStoredEntry, importSelectedMcpServers, and decision resolver', () => {
    const entry = buildUpsertStoredEntry('s1', { scope: 'global', serverId: 's1', transport: 'stdio', mode: 'lazy', command: 'node' }, {});
    assert.equal(entry.approvalPolicy, 'ask-all');

    const upserted: Array<{ approvalPolicy?: string }> = [];
    importSelectedMcpServers(
      { upsertServer: (input) => { upserted.push({ approvalPolicy: input.approvalPolicy }); return { serverId: input.serverId, transport: input.transport, mode: input.mode, toolCount: 0, pinnedTools: [], approvalPolicy: input.approvalPolicy }; } },
      [{ source: 'raw-json', serverId: 'imp-1', transport: 'stdio', mode: 'lazy', enabled: true, args: [], envKeys: [], headerKeys: [], hasInlineSecrets: false, inlineSecretKeys: [], alreadyConfigured: false, selected: true }],
      { scope: 'global' },
    );
    assert.equal(upserted[0]?.approvalPolicy, 'ask-all');

    assert.equal(resolveMcpToolApprovalDecision({ server: { serverId: 's1' }, wsSettings: { permissions: { codeExec: 'allow' } } as any }).mode, 'ask');
    assert.equal(resolveMcpToolApprovalDecision({ server: { serverId: 's1', approvalPolicy: 'allow-all' }, wsSettings: { permissions: { codeExec: 'deny' } } as any }).mode, 'deny');
  });

  it('3. records stopped before DELETE in McpHttpSessionPool, wires globalVault in headless runtime, aligns detectInlineSecretKeys, and maps get_mcp_prompt', async () => {
    const diag = new McpDiagnosticsService();
    const pool = new McpHttpSessionPool({ diagnostics: diag });
    let statusAtDelete: string | undefined;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        statusAtDelete = diag.getEntry('p1', 'srv1')?.status;
        return new Response('', { status: 204 });
      }
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }), {
          status: 200, headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-order-1' },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    await pool.run('p1', 'srv1', { url: 'https://mcp.example/mcp', fetchFn: mockFetch }, async () => 'ok');
    assert.equal(diag.getEntry('p1', 'srv1')?.status, 'connected');
    await pool.closeServer('p1', 'srv1');
    assert.equal(statusAtDelete, 'stopped');

    const root = mkdtempSync(join(tmpdir(), 'matrix-headless-vault-'));
    const rt = createHeadlessMatrixRuntime({ globalDir: join(root, 'global'), quickChat: true });
    try {
      assert.equal(rt.mcpRegistry.getVaultStore(), rt.globalRegistry.vault);
    } finally { rt.close(); safeRm(root); }

    assert.deepEqual(detectInlineSecretKeys(
      { GITHUB_TOKEN: '${vault:KEY}', RAW_TOKEN: '${RAW_ENV}', LOG_LEVEL: 'info' },
      { Authorization: 'Bearer ${vault:KEY}', 'X-Api-Key': '${RAW_ENV}' },
    ), ['RAW_TOKEN', 'X-Api-Key']);
    assert.deepEqual(detectInlineSecretKeys(undefined, { Authorization: 'Bearer ${RAW_ENV}' }), ['Authorization']);

    assert.equal(mapToolToCapability('get_mcp_prompt'), 'codeExec');
  });
});
