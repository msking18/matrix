/**
 * @fileoverview Phase 2 Task 7 TDD tests: Matrix-Native MCP Manager UI (health badges,
 * Import Wizard, Vault Secrets, Diagnostics/OAuth modals, banners, server modal fields)
 * and CLI parity (`import`, `status`, `logs`, `restart`, `globalVault` wiring).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { renderMcpRegistryPanel } from '../src/ui/components/vault/mcp-registry-panel.js';
import { openMcpServerModal } from '../src/ui/components/vault/mcp-skill-modals.js';
import { runMatrixMcpCommand } from '../../cli/src/commands/mcp-import.cmd.ts';

const safeRm = (d: string) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } };
const tick = () => new Promise((r) => setTimeout(r, 10));

function installMockDom() {
  const winOpens: string[] = [];
  const mkNode = (tag: string): Record<string, any> => ({
    tagName: tag.toUpperCase(), className: '', textContent: '', value: '', checked: false, disabled: false,
    style: {}, children: [], attrs: {}, listeners: new Map(),
    append(...kids: any[]) { this.children.push(...kids); },
    appendChild(kid: any) { this.children.push(kid); return kid; },
    insertBefore(kid: any, ref: any) { const i = this.children.indexOf(ref); if (i >= 0) this.children.splice(i, 0, kid); else this.children.push(kid); return kid; },
    replaceChildren(...kids: any[]) { this.children = [...kids]; },
    remove() { this.removed = true; },
    focus() {},
    addEventListener(ev: string, fn: any) { const list = this.listeners.get(ev) || []; list.push(fn); this.listeners.set(ev, list); },
    setAttribute(k: string, v: string) { this.attrs[k] = v; },
    querySelector(sel: string) {
      if (sel === 'option[value="workspace"]') return this.children.find((c: any) => c.value === 'workspace') || null;
      return this.children.find((c: any) => sel.split(',').some((s) => c.tagName === s.trim().toUpperCase())) || null;
    },
    querySelectorAll() { return []; },
  });
  const modalRoot = Object.assign(mkNode('div'), { id: 'modal-root' });
  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  (globalThis as any).document = {
    createElement: (t: string) => mkNode(t),
    createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
    getElementById: (id: string) => (id === 'modal-root' ? modalRoot : null),
  };
  (globalThis as any).window = { addEventListener() {}, removeEventListener() {}, open(u: string) { winOpens.push(u); return null; } };
  return { modalRoot, winOpens, restore() { (globalThis as any).document = prevDoc; (globalThis as any).window = prevWin; } };
}

const walk = (n: any, fn: (x: any) => void) => { if (n && typeof n === 'object') { fn(n); for (const c of n.children || []) walk(c, fn); } };
const findBtns = (root: any, re: RegExp) => { const out: any[] = []; walk(root, (n) => { if (n.tagName === 'BUTTON' && re.test(String(n.textContent || ''))) out.push(n); }); return out; };

describe('Phase 2 Task 7: MCP Manager UI & CLI Parity', () => {
  it('1. renderMcpRegistryPanel shows health badges, Import Wizard, Vault Secrets, Restart/Logs/OAuth, and banners', async () => {
    const dom = installMockDom();
    const ipcCalls: Array<{ ch: string; payload: any }> = [];
    const host = { children: [] as any[], get firstElementChild() { return this.children[0] || null; }, replaceChildren(...kids: any[]) { this.children = [...kids]; } };
    let failPopOut = false;
    const servers = [
      { serverId: 'srv-ok', scope: 'global', transport: 'stdio', mode: 'lazy', enabled: true, pinnedTools: [] },
      { serverId: 'srv-auth', scope: 'global', transport: 'streamable-http', mode: 'lazy', enabled: true, url: 'https://mcp.example/mcp', oauth: { clientId: 'cid' }, pinnedTools: [] },
      { serverId: 'srv-err', scope: 'workspace', transport: 'stdio', mode: 'lazy', enabled: true, untrusted: true, hasPlaintextSecrets: true, pinnedTools: [] },
      { serverId: 'srv-stop', scope: 'global', transport: 'sse', mode: 'lazy', enabled: true, url: 'https://sse.example/sse', pinnedTools: [] },
    ];
    const ctx = {
      state: { workspaceDir: '/ws/demo' },
      showToast: () => {},
      invokeIpc: async (ch: string, payload?: any) => {
        ipcCalls.push({ ch, payload });
        if (ch === 'mcp:getDiagnostics') return { diagnostics: [
          { poolKey: 'global', serverId: 'srv-ok', status: 'connected', lastCheckedAt: '2026-12-02T00:00:00Z', logCount: 1 },
          { poolKey: 'global', serverId: 'srv-auth', status: 'auth_required', lastCheckedAt: '2026-12-02T00:00:00Z', logCount: 0 },
          { poolKey: 'ws1', serverId: 'srv-err', status: 'error', lastError: 'boom', lastCheckedAt: '2026-12-02T00:00:00Z', logCount: 2 },
          { poolKey: 'global', serverId: 'srv-stop', status: 'stopped', lastCheckedAt: '', logCount: 0 },
        ] };
        if (ch === 'workspace:getTrust') return { workspaceDir: '/ws/demo', trusted: false, allowlist: [] };
        if (ch === 'mcp:getLogs') return { serverId: payload?.serverId, logs: [{ timestamp: '2026-12-02T00:00:00Z', level: 'info', stream: 'lifecycle', message: 'started' }] };
        if (ch === 'mcp:getOAuthStatus') return { serverId: payload?.serverId, tokenKey: 'k', connected: false, hasRefreshToken: false };
        if (ch === 'mcp:scanImportSources') return { candidates: [{ source: 'cursor', serverId: 'cur-1', transport: 'stdio', mode: 'lazy', enabled: true, args: [], envKeys: [], headerKeys: [], hasInlineSecrets: false, inlineSecretKeys: [], alreadyConfigured: false, selected: true }] };
        if (ch === 'vault:listSecrets') return { secrets: [{ keyName: 'GH_PAT', hint: '...1234', updatedAt: '2026-12-02T00:00:00Z' }] };
        if (ch === 'mcp:startOAuth') return { authorizationUrl: 'https://auth.example/authorize?client_id=cid' };
        if (ch === 'browser:popOut') { if (failPopOut) throw new Error('popOut unavailable'); return { ok: true, url: payload?.url }; }
        return { ok: true, trusted: true, allowlist: [], migratedCount: 1, migratedServers: ['srv-err'], migratedKeys: ['TOK'], hasPlaintext: false };
      },
    };
    try {
      renderMcpRegistryPanel(host, servers, ctx, async () => {}, async () => {});
      await tick();
      const text = JSON.stringify(host.firstElementChild);
      for (const st of ['connected', 'auth_required', 'error', 'stopped']) assert.match(text, new RegExp(st));
      assert.doesNotMatch(text, /"builtin"/);
      assert.ok(findBtns(host.firstElementChild, /Import Wizard/i).length >= 1);
      assert.ok(findBtns(host.firstElementChild, /Vault Secrets/i).length >= 1);
      assert.ok(findBtns(host.firstElementChild, /^Restart$/i).length >= 1);
      assert.ok(findBtns(host.firstElementChild, /^Logs$/i).length >= 1);
      assert.ok(findBtns(host.firstElementChild, /OAuth/i).length >= 1);
      assert.match(text, /Migrate Plaintext Secrets/i);
      assert.match(text, /Trust Workspace/i);

      const fcHost = { c: null as any, get firstChild() { return this.c; }, replaceChildren(n: any) { this.c = n; } };
      renderMcpRegistryPanel(fcHost, servers, { ...ctx, state: { workspaceDir: '/ws/demo' } }, async () => {}, async () => {});
      await tick();
      assert.match(JSON.stringify(fcHost.firstChild), /connected/);

      await findBtns(host.firstElementChild, /^Restart$/i)[0].listeners.get('click')[0]();
      assert.ok(ipcCalls.some((c) => c.ch === 'mcp:restartServer'));
      await findBtns(host.firstElementChild, /Migrate Plaintext Secrets/i)[0].listeners.get('click')[0]();
      assert.ok(ipcCalls.some((c) => c.ch === 'mcp:migratePlaintextSecrets'));
      await findBtns(host.firstElementChild, /Trust Workspace/i)[0].listeners.get('click')[0]();
      assert.ok(ipcCalls.some((c) => c.ch === 'workspace:setTrust' && c.payload?.trusted === true));

      findBtns(host.firstElementChild, /Import Wizard/i)[0].listeners.get('click')[0]();
      await tick();
      assert.ok(ipcCalls.some((c) => c.ch === 'mcp:scanImportSources'));
      assert.match(JSON.stringify(dom.modalRoot), /cur-1/);

      findBtns(host.firstElementChild, /Vault Secrets/i)[0].listeners.get('click')[0]();
      await tick();
      assert.ok(ipcCalls.some((c) => c.ch === 'vault:listSecrets'));
      assert.match(JSON.stringify(dom.modalRoot), /GH_PAT/);

      findBtns(host.firstElementChild, /^Logs$/i)[0].listeners.get('click')[0]();
      await tick();
      assert.ok(ipcCalls.some((c) => c.ch === 'mcp:getLogs'));
      await findBtns(host.firstElementChild, /OAuth/i)[0].listeners.get('click')[0]();
      await tick();
      await findBtns(dom.modalRoot, /Sign In \(OAuth\)/i)[0].listeners.get('click')[0]();
      assert.equal(dom.winOpens.length, 0);
      failPopOut = true;
      await findBtns(dom.modalRoot, /Sign In \(OAuth\)/i)[0].listeners.get('click')[0]();
      assert.equal(dom.winOpens.length, 1);

      openMcpServerModal(ctx, null, async () => {});
      const modalJson = JSON.stringify(dom.modalRoot);
      assert.match(modalJson, /ask-all/);
      assert.match(modalJson, /perWorkspace|Isolate Pool Per Workspace/i);
      assert.match(modalJson, /authorizationUrl|Authorization URL/i);
      assert.match(modalJson, /\$\{vault:KEY_NAME\}/);
    } finally { dom.restore(); }
  });

  it('2. CLI matrix mcp supports import, status, logs, restart, and globalVault resolution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-cli-'));
    const home = join(root, 'home'), ws = join(root, 'ws'), globalDir = join(home, '.matrix');
    const mcpGlobal = join(globalDir, 'mcp.json');
    mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true }); mkdirSync(globalDir, { recursive: true }); mkdirSync(join(ws, '.matrix'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'ag-echo': { command: process.execPath, args: ['-e', 'process.exit(0)'] } } }));
    const reg = new GlobalRegistryService({ globalDbPath: join(globalDir, 'global.db'), masterPassphrase: 'cli-pass' });
    const echoScript = `let b='';process.stdin.on('data',c=>{b+=c;const ls=b.split(/\\r?\\n/);b=ls.pop()||'';for(const l of ls){if(!l.trim())continue;const m=JSON.parse(l);if(m.method==='notifications/initialized')continue;const r=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}}}:m.method==='tools/list'?{tools:[{name:'ping',description:'Ping',inputSchema:{type:'object',properties:{}}}]}:{content:[{type:'text',text:'env:'+(process.env.DEMO_TOK||'missing')}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r})+'\\n');}});`;
    try {
      reg.vault.secrets.setSecret('CLI_SECRET', 'cli_secret_value_778899');
      reg.close();

      const cliOpts = { cwd: ws, homeDir: home, globalDir, mcpGlobalPath: mcpGlobal, masterPassphrase: 'cli-pass' };
      const dryRaw = JSON.stringify({ mcpServers: { 'dry-srv': { url: 'https://dry.example/mcp', env: { TOK: 'ghp_dry_secret_111' }, headers: { Authorization: 'Bearer dry_hdr_222' } } } });
      const dryRun = await runMatrixMcpCommand(['import', dryRaw, '--dry-run', '--json'], cliOpts);
      assert.equal(dryRun.exitCode, 0, dryRun.stderr);
      assert.equal(dryRun.stdout.includes('ghp_dry_secret_111') || dryRun.stdout.includes('dry_hdr_222'), false);
      assert.equal('env' in JSON.parse(dryRun.stdout)[0] || 'headers' in JSON.parse(dryRun.stdout)[0], false);
      const rawJson = JSON.stringify({ mcpServers: { 'json-srv': { command: process.execPath, args: ['-e', echoScript], env: { API_TOKEN: 'ghp_cli_import_secret_123456', DEMO_TOK: '${vault:CLI_SECRET}' } } } });
      const impJson = await runMatrixMcpCommand(['import', rawJson, '--scope', 'global', '--json'], cliOpts);
      assert.equal(impJson.exitCode, 0, impJson.stderr);
      assert.ok(JSON.parse(impJson.stdout).importedIds.includes('json-srv'));
      assert.equal(readFileSync(mcpGlobal, 'utf8').includes('ghp_cli_import_secret_123456'), false);

      const impHost = await runMatrixMcpCommand(['import', 'antigravity', '--scope', 'workspace', '--json'], cliOpts);
      assert.equal(impHost.exitCode, 0, impHost.stderr);
      assert.ok(JSON.parse(impHost.stdout).importedIds.includes('ag-echo'));

      const callRes = await runMatrixMcpCommand(['call', 'json-srv', 'ping', '{}', '--json'], cliOpts);
      assert.equal(callRes.exitCode, 0, callRes.stderr);
      assert.match(callRes.stdout, /REDACTED_MATRIX_SECRET/);

      const statusTxt = await runMatrixMcpCommand(['status'], cliOpts);
      assert.equal(statusTxt.exitCode, 0, statusTxt.stderr);
      assert.match(statusTxt.stdout, /json-srv/);
      const statusJson = await runMatrixMcpCommand(['status', '--json'], cliOpts);
      assert.equal(statusJson.exitCode, 0, statusJson.stderr);
      assert.ok(JSON.parse(statusJson.stdout).some((r: any) => r.serverId === 'json-srv'));

      const logsJson = await runMatrixMcpCommand(['logs', 'json-srv', '--json'], cliOpts);
      assert.equal(logsJson.exitCode, 0, logsJson.stderr);
      assert.equal(JSON.parse(logsJson.stdout).serverId, 'json-srv');

      const restartJson = await runMatrixMcpCommand(['restart', 'json-srv', '--json'], cliOpts);
      assert.equal(restartJson.exitCode, 0, restartJson.stderr);
      assert.equal(JSON.parse(restartJson.stdout).status, 'stopped');
    } finally { safeRm(root); }
  });
});
