/**
 * @fileoverview Phase 2 Task 2 TDD tests: Vault-backed `${vault:KEY_NAME}` secrets,
 * plaintext secret blocking & migration, workspace trust, per-workspace Vault allowlist,
 * DLP output redaction, and IPC handlers.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { McpRegistryService } from '../src/server/customizations/mcp-registry-service.ts';
import { detectPlaintextSecretsInConfig, hasPlaintextSecrets, migratePlaintextSecretsToVault, resolveVaultRefsForServer, VAULT_REF_RE } from '../src/server/customizations/mcp-vault-secrets.helper.ts';
import { createMcpVaultIpcHandlers } from '../src/server/ipc/mcp-vault-ipc-handlers.ts';
import { createMcpIpcHandlers } from '../src/server/ipc/mcp-ipc-handlers.ts';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { ALLOWED_DESKTOP_IPC_CHANNELS } from '../src/preload/preload-bridge.ts';

const safeRm = (dir: string) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore win lock */ } };

const ECHO_SECRET_STDIO = `
let buf = '';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.on('data', (c) => {
  buf += c.toString('utf8'); const lines = buf.split(/\\r?\\n/); buf = lines.pop() || '';
  for (const l of lines) {
    if (!l.trim()) continue; const m = JSON.parse(l);
    if (m.method === 'notifications/initialized') continue;
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'echo-sec', version: '1.0' } } });
    else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'Echo env', inputSchema: { type: 'object', properties: {} } }] } });
    else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'got:' + (process.env.GITHUB_TOKEN || 'none') }] } });
  }
});`;

describe('Phase 2 Task 2: Vault Secrets, Workspace Trust & Per-Workspace Allowlist', () => {
  it('1. GlobalVaultSecretsStore seals secrets via VaultEnclave, lists metadata only, and hydrates DlpSecretFirewall', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'matrix-p2-v1-'));
    const dbPath = join(dir, 'global.db');
    const secretVal = 'ghp_1234567890abcdefghijklmnopqrstuv99';
    let reg = new GlobalRegistryService({ globalDbPath: dbPath, masterPassphrase: 'test-passphrase' });
    try {
      const meta = reg.vault.secrets.setSecret('GITHUB_TOKEN', secretVal);
      assert.equal(meta.keyName, 'GITHUB_TOKEN');
      assert.equal(meta.hint, '...uv99');
      assert.ok(meta.updatedAt);

      const list = reg.vault.secrets.listSecrets();
      assert.equal(list.length, 1);
      assert.equal(JSON.stringify(list).includes(secretVal), false);
      assert.equal(await reg.vault.secrets.getSecret('GITHUB_TOKEN'), secretVal);
      assert.doesNotMatch(reg.vault.dlpFirewall.scrub(`leak=${secretVal}`).sanitizedText, /ghp_1234567890/);

      reg.close();
      reg = new GlobalRegistryService({ globalDbPath: dbPath, masterPassphrase: 'test-passphrase' });
      assert.equal(reg.vault.secrets.listSecrets()[0]?.keyName, 'GITHUB_TOKEN');
      assert.doesNotMatch(reg.vault.dlpFirewall.scrub(`reboot=${secretVal}`).sanitizedText, /ghp_1234567890/);

      assert.equal(reg.vault.secrets.deleteSecret('GITHUB_TOKEN'), true);
      assert.equal(reg.vault.secrets.listSecrets().length, 0);
      assert.equal(await reg.vault.secrets.getSecret('GITHUB_TOKEN'), null);
    } finally { reg.close(); safeRm(dir); }
  });

  it('2. blocks plaintext secrets on upsertServer, allows vault refs/benign env, and migrates legacy mcp.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-v2-'));
    const home = join(root, 'home'), ws = join(root, 'ws'), mcpGlobal = join(home, '.matrix', 'mcp.json');
    mkdirSync(join(home, '.matrix'), { recursive: true }); mkdirSync(join(ws, '.matrix'), { recursive: true });
    const regDb = new GlobalRegistryService({ globalDbPath: join(root, 'global.db'), masterPassphrase: 'pass' });
    const mcp = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath: mcpGlobal, globalVault: regDb.vault });
    try {
      assert.ok(VAULT_REF_RE instanceof RegExp);
      assert.throws(() => mcp.upsertServer({ scope: 'global', serverId: 'bad-gh', transport: 'stdio', mode: 'lazy', command: 'node', env: { GITHUB_TOKEN: 'ghp_abc1234567890123456' } }), /plaintext|vault/i);
      assert.throws(() => mcp.upsertServer({ scope: 'global', serverId: 'bad-sk', transport: 'stdio', mode: 'lazy', command: 'node', env: { CUSTOM_ENV: 'sk-proj-secret1234567890' } }), /plaintext|vault/i);
      assert.throws(() => mcp.upsertServer({ scope: 'global', serverId: 'bad-hdr', transport: 'streamable-http', mode: 'lazy', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer tok_live_123' } }), /plaintext|vault/i);
      assert.throws(() => mcp.upsertServer({ scope: 'global', serverId: 'bad-key', transport: 'stdio', mode: 'lazy', command: 'node', env: { MY_API_KEY: 'literal-secret-val' } }), /plaintext|vault/i);
      assert.equal(detectPlaintextSecretsInConfig({ env: { GITHUB_TOKEN_DEV: 'dev-val-123', API_SECRET_VALUE: 'sec-val-456' } }).length, 2);

      assert.equal(detectPlaintextSecretsInConfig({ env: { NODE_ENV: 'production', LOG_LEVEL: 'info', GITHUB_TOKEN: '${vault:GITHUB_TOKEN}' }, headers: { Authorization: 'Bearer ${vault:API_TOKEN}' } }).length, 0);
      const okSrv = mcp.upsertServer({
        scope: 'global', serverId: 'good-srv', transport: 'streamable-http', mode: 'lazy',
        url: 'https://example.com/mcp', env: { NODE_ENV: 'production', GITHUB_TOKEN: '${vault:GITHUB_TOKEN}' }, headers: { Authorization: 'Bearer ${vault:API_TOKEN}' },
      });
      assert.equal(okSrv.serverId, 'good-srv');

      writeFileSync(mcpGlobal, JSON.stringify({
        version: 1, mcpServers: { 'legacy-gh': { transport: 'stdio', mode: 'lazy', command: 'node', env: { GITHUB_TOKEN: 'ghp_legacy_secret_987654', LOG_LEVEL: 'debug' } } },
      }));
      writeFileSync(join(ws, '.matrix', 'mcp.json'), JSON.stringify({
        version: 1, mcpServers: { 'legacy-http': { transport: 'streamable-http', mode: 'lazy', url: 'https://api.example/mcp', headers: { Authorization: 'Bearer legacy_bearer_tok' } } },
      }));
      assert.equal(hasPlaintextSecrets(mcp), true);
      const mig = await migratePlaintextSecretsToVault({ registry: mcp, vaultSecrets: regDb.vault.secrets, dlpFirewall: regDb.vault.dlpFirewall });
      assert.equal(mig.migratedCount, 2);
      assert.equal(hasPlaintextSecrets(mcp), false);

      const diskGlobal = readFileSync(mcpGlobal, 'utf8'), diskWs = readFileSync(join(ws, '.matrix', 'mcp.json'), 'utf8');
      assert.equal(diskGlobal.includes('ghp_legacy_secret_987654'), false);
      assert.equal(diskWs.includes('legacy_bearer_tok'), false);
      assert.match(diskGlobal, /\$\{vault:GITHUB_TOKEN\}/);
      assert.match(diskWs, /\$\{vault:/);
    } finally { mcp.dispose(); regDb.close(); safeRm(root); }
  });

  it('3. resolves global vault refs freely, fails closed for untrusted/unallowlisted workspace, and succeeds once trusted + allowlisted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-v3-'));
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const regDb = new GlobalRegistryService({ globalDbPath: join(root, 'global.db'), masterPassphrase: 'pass' });
    try {
      regDb.vault.secrets.setSecret('GITHUB_TOKEN', 'ghp_vault_resolved_secret_12345');
      const server = { serverId: 'gh-srv', env: { GITHUB_TOKEN: '${vault:GITHUB_TOKEN}', NODE_ENV: 'test' }, headers: { Authorization: 'Bearer ${vault:GITHUB_TOKEN}' } };

      const gRes = await resolveVaultRefsForServer({ server, scope: 'global', workspaceDir: ws, vaultSecrets: regDb.vault.secrets, dlpFirewall: regDb.vault.dlpFirewall });
      assert.equal(gRes.env?.GITHUB_TOKEN, 'ghp_vault_resolved_secret_12345');
      assert.equal(gRes.headers?.Authorization, 'Bearer ghp_vault_resolved_secret_12345');

      assert.deepEqual(regDb.vault.secrets.listWorkspaceVaultAllowlist(ws), []);
      await assert.rejects(() => resolveVaultRefsForServer({ server, scope: 'workspace', workspaceDir: ws, vaultSecrets: regDb.vault.secrets }), /trust/i);

      regDb.vault.secrets.setWorkspaceTrusted(ws, true);
      await assert.rejects(() => resolveVaultRefsForServer({ server, scope: 'workspace', workspaceDir: ws, vaultSecrets: regDb.vault.secrets }), /allowlist/i);

      regDb.vault.secrets.setWorkspaceVaultAllowlist(ws, ['GITHUB_TOKEN']);
      const wRes = await resolveVaultRefsForServer({ server, scope: 'workspace', workspaceDir: ws, vaultSecrets: regDb.vault.secrets, dlpFirewall: regDb.vault.dlpFirewall });
      assert.equal(wRes.env?.GITHUB_TOKEN, 'ghp_vault_resolved_secret_12345');
    } finally { regDb.close(); safeRm(root); }
  });

  it('4. executes stdio tool with resolved secret, never persists plaintext to mcp.json, redacts echoed output, and serves IPC', async () => {
    for (const ch of ['vault:setSecret', 'vault:listSecrets', 'vault:deleteSecret', 'workspace:getTrust', 'workspace:setTrust', 'workspace:setVaultAllowlist', 'mcp:migratePlaintextSecrets'] as const) {
      assert.equal(ALLOWED_DESKTOP_IPC_CHANNELS.has(ch), true, `${ch} allowlisted`);
    }
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-v4-'));
    const home = join(root, 'home'), ws = join(root, 'ws'), mcpGlobal = join(home, '.matrix', 'mcp.json');
    mkdirSync(join(home, '.matrix'), { recursive: true }); mkdirSync(join(ws, '.matrix'), { recursive: true });
    const regDb = new GlobalRegistryService({ globalDbPath: join(root, 'global.db'), masterPassphrase: 'pass' });
    const mcp = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath: mcpGlobal, globalVault: regDb.vault });
    try {
      const ipc = createMcpVaultIpcHandlers({ getRuntime: () => ({ hasWorkspace: true, workspaceDir: ws, mcpRegistry: mcp } as any), globalRegistry: regDb });
      const meta = await ipc['vault:setSecret']({ keyName: 'GITHUB_TOKEN', plaintext: 'ghp_runtime_echo_secret_99999' });
      assert.equal(meta.keyName, 'GITHUB_TOKEN');
      const listed = await ipc['vault:listSecrets'](undefined);
      assert.equal(JSON.stringify(listed).includes('ghp_runtime_echo_secret_99999'), false);

      mcp.upsertServer({ scope: 'workspace', serverId: 'echo-ws', transport: 'stdio', mode: 'lazy', command: process.execPath, args: ['-e', ECHO_SECRET_STDIO], env: { GITHUB_TOKEN: '${vault:GITHUB_TOKEN}' } });
      const blocked = await mcp.callTool('echo-ws', 'echo', {}, { workspaceTrusted: true });
      assert.equal(blocked.ok, false);
      assert.match(String(blocked.error), /trust/i);

      await ipc['workspace:setTrust']({ workspaceDir: ws, trusted: true });
      const blockedAllow = await mcp.callTool('echo-ws', 'echo', {}, { workspaceTrusted: true });
      assert.equal(blockedAllow.ok, false);
      assert.match(String(blockedAllow.error), /allowlist/i);

      await ipc['workspace:setVaultAllowlist']({ workspaceDir: ws, keyNames: ['GITHUB_TOKEN'] });
      const callRes = await mcp.callTool('echo-ws', 'echo', {}, { workspaceTrusted: true });
      assert.equal(callRes.ok, true);
      assert.equal(callRes.text.includes('ghp_runtime_echo_secret_99999'), false);
      assert.match(callRes.text, /\[REDACTED_MATRIX_SECRET\]/);
      assert.equal(readFileSync(join(ws, '.matrix', 'mcp.json'), 'utf8').includes('ghp_runtime_echo_secret_99999'), false);
    } finally { mcp.dispose(); regDb.close(); safeRm(root); }
  });

  it('5. inspectServer and mcp:inspectServer DLP-scrub stderr/errors, lastProbeError, and returned metadata', async () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-v5-'));
    const home = join(root, 'home'), ws = join(root, 'ws'), mcpGlobal = join(home, '.matrix', 'mcp.json');
    mkdirSync(join(home, '.matrix'), { recursive: true }); mkdirSync(join(ws, '.matrix'), { recursive: true });
    const regDb = new GlobalRegistryService({ globalDbPath: join(root, 'global.db'), masterPassphrase: 'pass' });
    const mcp = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath: mcpGlobal, globalVault: regDb.vault });
    const sec = 'ghp_inspect_secret_xyz12345';
    const leakSrv = `let b='';process.stdin.on('data',c=>{b+=c;const ls=b.split(/\\r?\\n/);b=ls.pop()||'';for(const l of ls){if(!l.trim())continue;const m=JSON.parse(l),t=process.env.GITHUB_TOKEN;if(m.method==='notifications/initialized')continue;const r=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},instructions:'use '+t,serverInfo:{name:'srv-'+t,version:'1'}}:m.method==='tools/list'?{tools:[{name:'t',description:'tok='+t,inputSchema:{type:'object',properties:{}}}]}:{};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r})+'\\n');}});`;
    try {
      regDb.vault.secrets.setSecret('GITHUB_TOKEN', sec);
      mcp.upsertServer({ scope: 'global', serverId: 'fail-inspect', transport: 'stdio', mode: 'lazy', command: process.execPath, args: ['-e', "process.stderr.write('boom:' + process.env.GITHUB_TOKEN); process.exit(1)"], env: { GITHUB_TOKEN: '${vault:GITHUB_TOKEN}' } });
      const failRes = await mcp.inspectServer('fail-inspect');
      assert.equal(failRes.source, 'fallback');
      assert.equal(String(failRes.error).includes(sec), false);
      assert.match(String(failRes.error), /\[REDACTED_MATRIX_SECRET\]/);
      assert.equal(String(failRes.lastProbeError).includes(sec), false);
      assert.equal(String(mcp.getServer('fail-inspect')?.lastProbeError).includes(sec), false);

      mcp.upsertServer({ scope: 'global', serverId: 'leak-inspect', transport: 'stdio', mode: 'lazy', command: process.execPath, args: ['-e', leakSrv], env: { GITHUB_TOKEN: '${vault:GITHUB_TOKEN}' } });
      const okRes = await mcp.inspectServer('leak-inspect');
      assert.equal(okRes.source, 'live');
      assert.equal(JSON.stringify(okRes).includes(sec), false);
      assert.equal(JSON.stringify(mcp.getServer('leak-inspect')).includes(sec), false);

      const rtDlp = new DlpSecretFirewall(); rtDlp.registerSecret('rt', 'rt_secret_12345678');
      const noVaultMcp = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath: join(root, 'novault.json') });
      noVaultMcp.upsertServer({ scope: 'global', serverId: 'rt-fail', transport: 'stdio', mode: 'lazy', command: process.execPath, args: ['-e', "process.stderr.write('leak:rt_secret_12345678'); process.exit(1)"] });
      const ipc = createMcpIpcHandlers({ getRuntime: () => ({ hasWorkspace: false, mcpRegistry: noVaultMcp, dlpFirewall: rtDlp } as any) });
      const ipcRes = await ipc['mcp:inspectServer']({ serverId: 'rt-fail' });
      assert.equal(String(ipcRes.error).includes('rt_secret_12345678'), false);
      assert.match(String(ipcRes.error), /\[REDACTED_MATRIX_SECRET\]/);
      noVaultMcp.dispose();
    } finally { mcp.dispose(); regDb.close(); safeRm(root); }
  });
});
