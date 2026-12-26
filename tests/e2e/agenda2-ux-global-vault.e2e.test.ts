/** @fileoverview E2E & unit tests for Agenda 2: Unbound startup, Global Vault, readFile, Grouped Memory, Quick Chat isolation, and CSP-safe Markdown. */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ensureProjectMemoryInitialized } from '../../packages/memory-bridge/src/index.ts';
import { ControlPlaneServer } from '../../apps/desktop/src/server/http/control-plane-server.ts';
import { CustomizationsScanner } from '../../apps/desktop/src/server/customizations/customizations-scanner.ts';
import { buildAgentMessages } from '../../apps/desktop/src/server/turns/agent-turn-fallback.ts';
import { renderSafeMarkdown, stripMarkdownPreview } from '../../apps/desktop/src/ui/components/core/markdown-renderer.js';

const AUTH = new Map<string, string>();
const ipc = async <T = unknown>(baseUrl: string, channel: string, payload?: unknown) => {
  const token = AUTH.get(baseUrl);
  const res = await fetch(`${baseUrl}/api/ipc`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ channel, payload }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; result?: T; error?: string } };
};

function createLegacyWorkspace(wsDir: string): void {
  mkdirSync(join(wsDir, '.matrix'), { recursive: true });
  const db = new DatabaseSync(join(wsDir, '.matrix', 'matrix.db'));
  try {
    db.exec(`
      CREATE TABLE api_keys (id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL, encrypted_key BLOB NOT NULL, key_hint TEXT NOT NULL, daily_budget_usd REAL, monthly_budget_usd REAL, remote_credit_limit_usd REAL, remote_credit_remaining_usd REAL, remote_usage_usd REAL, last_remote_sync_at TEXT, daily_token_limit INTEGER, monthly_token_limit INTEGER, alert_threshold_pct REAL DEFAULT 0.80, hard_stop_on_limit INTEGER DEFAULT 1, status TEXT DEFAULT 'ACTIVE', created_at TEXT NOT NULL);
      CREATE TABLE discovered_models (id TEXT PRIMARY KEY, api_key_id TEXT REFERENCES api_keys(id), provider TEXT NOT NULL, model_id TEXT NOT NULL, display_name TEXT NOT NULL, context_window INTEGER NOT NULL, max_output_tokens INTEGER, supports_tools INTEGER DEFAULT 1, supports_thinking INTEGER DEFAULT 0, supports_caching INTEGER DEFAULT 0, supports_vision INTEGER DEFAULT 0, quantization TEXT, estimated_vram_mb INTEGER, is_loaded_in_vram INTEGER DEFAULT 0, input_cost_per_1m_usd REAL DEFAULT 0, output_cost_per_1m_usd REAL DEFAULT 0, cached_read_cost_per_1m_usd REAL DEFAULT 0, upstream_endpoints_json TEXT, is_visible INTEGER NOT NULL DEFAULT 1, default_thinking_level TEXT NOT NULL DEFAULT 'auto', last_discovered_at TEXT NOT NULL);
      CREATE TABLE usage_ledger (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, date_day TEXT NOT NULL, date_month TEXT NOT NULL, project_id TEXT NOT NULL, conversation_node_id TEXT NOT NULL, api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL, provider TEXT NOT NULL, requested_model_id TEXT NOT NULL, model_id TEXT NOT NULL, upstream_provider TEXT, provider_generation_id TEXT, was_model_swapped INTEGER DEFAULT 0, role TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cached_read_tokens INTEGER NOT NULL DEFAULT 0, cached_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, latency_ms INTEGER NOT NULL, was_dead_end INTEGER NOT NULL DEFAULT 0);
    `);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO api_keys (id, provider, label, encrypted_key, key_hint, status, created_at) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?)`)
      .run('legacy-key-1', 'gemini', 'Legacy Key', new Uint8Array([1, 2, 3]), 'AIza...leg', now);
    db.prepare(`INSERT INTO discovered_models (id, api_key_id, provider, model_id, display_name, context_window, last_discovered_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('legacy-dm-1', 'legacy-key-1', 'gemini', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1000000, now);
  } finally { db.close(); }
}

describe('Agenda 2: Global Vault, Unbound Startup, Security, Memory & Markdown', () => {
  let rootDir = '', agDir = '', globalDbPath = '';

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'matrix-ag2-'));
    agDir = join(rootDir, 'ag-memory');
    globalDbPath = join(rootDir, 'global.db');
    mkdirSync(agDir, { recursive: true });
  });

  afterEach(() => { rmSync(rootDir, { recursive: true, force: true }); });

  it('Test 1: Unbound startup, Global Vault, legacy migration & enclave survival across rebinds', async () => {
    const wsLegacy = join(rootDir, 'ws-legacy'), wsB = join(rootDir, 'ws-b');
    mkdirSync(wsB, { recursive: true });
    createLegacyWorkspace(wsLegacy);

    const server = new ControlPlaneServer({
      host: '127.0.0.1', port: 0, workspaceDir: null, globalDbPath,
      masterPassphrase: 'ag2-test-pass', agMemoryDataDir: agDir, enableLiveHardware: false,
    });
    const addr = await server.start();
    AUTH.set(addr.url, server.getAuthToken());
    try {
      const health = await (await fetch(`${addr.url}/api/health`)).json() as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.workspaceDir, null);

      assert.equal((await ipc<{ workspaceDir: string }>(addr.url, 'workspace:getContext')).body.result?.workspaceDir, '');
      assert.deepEqual((await ipc<{ nodes: unknown[]; edges: unknown[] }>(addr.url, 'dag:getWorkspaceGraph', {})).body.result, { projectId: '', nodes: [], edges: [] });
      assert.equal((await ipc(addr.url, 'settings:updateProjectOverrides', { budgetAlertPct: 90 })).body.ok, false);

      assert.equal((await ipc(addr.url, 'vault:storeKey', { id: 'global-key-1', provider: 'gemini', label: 'Global 1', plaintextKey: 'AIza-demo-global-1' })).body.ok, true);
      assert.equal(((await ipc<Array<{ id: string }>>(addr.url, 'vault:listMaskedKeys')).body.result ?? []).some((k) => k.id === 'global-key-1'), true);
      assert.equal((await ipc(addr.url, 'vault:updateKey', { id: 'global-key-1', status: 'ACTIVE', label: 'Global One' })).body.ok, true);

      const created = await ipc<{ conversation: { id: string } }>(addr.url, 'quickChat:create', { title: 'Unbound Chat' });
      assert.equal(created.body.ok, true);
      const convId = created.body.result!.conversation.id;
      assert.equal((await ipc(addr.url, 'quickChat:getTranscript', { conversationId: convId })).body.ok, true);
      const turn = await ipc(addr.url, 'orchestrator:startTurn', { mode: 'quick_chat', conversationId: convId, prompt: 'Ping', provider: 'gemini', modelId: 'gemini-2.5-flash' });
      assert.equal(turn.body.ok, true);

      assert.equal((await ipc(addr.url, 'workspace:switchProject', { workspaceDir: wsLegacy })).body.ok, true);
      const afterMig = await ipc<Array<{ id: string }>>(addr.url, 'vault:listMaskedKeys');
      const migIds = (afterMig.body.result ?? []).map((k) => k.id);
      assert.equal(migIds.includes('global-key-1') && migIds.includes('legacy-key-1'), true);

      const legacyDb = new DatabaseSync(join(wsLegacy, '.matrix', 'matrix.db'));
      try {
        const fks = legacyDb.prepare('PRAGMA foreign_key_list(usage_ledger)').all() as Array<{ table: string }>;
        assert.equal(fks.some((f) => f.table === 'api_keys'), false);
      } finally { legacyDb.close(); }

      assert.equal((await ipc(addr.url, 'workspace:switchProject', { workspaceDir: wsB })).body.ok, true);
      assert.equal((await ipc(addr.url, 'vault:storeKey', { id: 'global-key-2', provider: 'openai', label: 'Global 2', plaintextKey: 'sk-demo-global-2' })).body.ok, true);
      const finalIds = ((await ipc<Array<{ id: string }>>(addr.url, 'vault:listMaskedKeys')).body.result ?? []).map((k) => k.id);
      assert.equal(['global-key-1', 'legacy-key-1', 'global-key-2'].every((id) => finalIds.includes(id)), true);
    } finally { await server.stop(); }
  });

  it('Test 2: workspace:readFile enforces containment, secret deny, and binary rejection', async () => {
    const ws = join(rootDir, 'ws-read');
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(rootDir, 'outside.txt'), 'secret-outside', 'utf8');
    writeFileSync(join(ws, 'src', 'hello.ts'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
    writeFileSync(join(ws, '.env'), 'API_KEY=secret', 'utf8');
    writeFileSync(join(ws, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));

    const server = new ControlPlaneServer({ host: '127.0.0.1', port: 0, workspaceDir: ws, globalDbPath, agMemoryDataDir: agDir, enableLiveHardware: false });
    const addr = await server.start();
    AUTH.set(addr.url, server.getAuthToken());
    try {
      const okRes = await ipc<{ filePath: string; content: string; lineCount: number; truncated: boolean }>(addr.url, 'workspace:readFile', { filePath: 'src/hello.ts' });
      assert.equal(okRes.body.ok, true);
      assert.equal(okRes.body.result?.filePath, 'src/hello.ts');
      assert.equal(okRes.body.result?.lineCount, 3);
      assert.equal(okRes.body.result?.truncated, false);
      assert.match(okRes.body.result?.content ?? '', /export const x = 1/);

      for (const badPath of ['../outside.txt', '.env', 'bin.dat']) {
        assert.equal((await ipc(addr.url, 'workspace:readFile', { filePath: badPath })).body.ok, false, `Expected ${badPath} to be rejected`);
      }
    } finally { await server.stop(); }
  });

  it('Test 3: memory:searchAll groups recent Matrix workspaces active-first', async () => {
    const wsA = join(rootDir, 'ws-a'), wsB = join(rootDir, 'ws-b');
    mkdirSync(wsA, { recursive: true }); mkdirSync(wsB, { recursive: true });
    ensureProjectMemoryInitialized(wsA, { projectName: 'ws-a', dataRoot: agDir });
    ensureProjectMemoryInitialized(wsB, { projectName: 'ws-b', dataRoot: agDir });

    const server = new ControlPlaneServer({ host: '127.0.0.1', port: 0, workspaceDir: wsA, globalDbPath, agMemoryDataDir: agDir, enableLiveHardware: false });
    const addr = await server.start();
    AUTH.set(addr.url, server.getAuthToken());
    try {
      assert.equal((await ipc(addr.url, 'workspace:switchProject', { workspaceDir: wsB })).body.ok, true);
      const memRes = await ipc<{ projectGroups: Array<{ workspaceDir: string; isActive: boolean; initialized: boolean; nodes: unknown[] }> }>(addr.url, 'memory:searchAll', { scope: 'all' });
      assert.equal(memRes.body.ok, true);
      const groups = memRes.body.result?.projectGroups ?? [];
      assert.equal(groups.length, 2);
      assert.equal(groups[0].isActive, true);
      assert.equal(groups[1].isActive, false);
      assert.equal(groups.every((g) => g.initialized && g.nodes.length > 0), true);
    } finally { await server.stop(); }
  });

  it('Test 4: buildAgentMessages isolates Quick Chat mode from WORKSPACE rules', () => {
    const ws = join(rootDir, 'ws-rules');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'AGENTS.md'), '# Repo Agent Rules\nAlways follow strict rules.\n', 'utf8');
    writeFileSync(join(ws, 'PROJECT_TRACKER.md'), '# Project Tracker\nCurrent sprint goals.\n', 'utf8');
    const scanner = new CustomizationsScanner(ws, { homeDir: rootDir, agMemoryDataDir: agDir });

    const impSys = buildAgentMessages({ mode: 'quick_chat', prompt: 'hi', conversationId: 'c1' }, [], { workspaceDir: ws, scanner })[0].content;
    assert.equal(impSys.includes('[WORKSPACE:AGENTS.md]'), false);
    assert.equal(impSys.includes('[WORKSPACE:PROJECT_TRACKER.md]'), false);
    assert.equal(impSys.includes('isolated Quick Chat'), true);

    const projSys = buildAgentMessages({ mode: 'project', prompt: 'hi', nodeId: 'n1' }, [], { workspaceDir: ws, scanner })[0].content;
    assert.equal(projSys.includes('[WORKSPACE:AGENTS.md]') || projSys.includes('[WORKSPACE:PROJECT_TRACKER.md]'), true);
  });

  it('Test 5: CSP-safe renderSafeMarkdown & stripMarkdownPreview avoid innerHTML and sanitize links', () => {
    assert.equal(stripMarkdownPreview('# Title\n**Bold** ~~old~~ [Docs](https://example.com) `code`'), 'Title Bold old Docs code');
    const mkEl = (tag: string) => {
      const node: Record<string, unknown> = {
        tagName: tag.toLowerCase(), className: '', textContent: '', children: [] as unknown[],
        append(...items: unknown[]) { (this.children as unknown[]).push(...items); },
        addEventListener() {},
      };
      Object.defineProperty(node, 'innerHTML', {
        get() { throw new Error('innerHTML forbidden'); },
        set() { throw new Error('innerHTML forbidden'); },
      });
      return node;
    };
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = { createElement: mkEl, createTextNode: (t: string) => ({ nodeType: 3, textContent: t }) };
    try {
      const view = renderSafeMarkdown('#### Heading\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n- [x] Done\n\n[Ok](https://x.test) [Bad](javascript:alert(1)) ~~strike~~') as unknown as { children: Array<Record<string, unknown>> };
      const find = (n: unknown, pred: (x: Record<string, unknown>) => boolean): Array<Record<string, unknown>> => {
        if (!n || typeof n !== 'object') return [];
        const r = n as Record<string, unknown>, out = pred(r) ? [r] : [];
        for (const c of (r.children as unknown[] | undefined) ?? []) out.push(...find(c, pred));
        return out;
      };
      assert.equal(['h4', 'table', 'thead', 'tbody', 'del'].every((t) => find(view, (n) => n.tagName === t).length === 1), true);
      assert.equal(find(view, (n) => String(n.className).includes('md-task-item')).length, 1);
      assert.equal(find(view, (n) => n.tagName === 'input' && n.type === 'checkbox').length, 1);
      const links = find(view, (n) => String(n.className).includes('md-link'));
      assert.equal(links.length, 1);
      assert.equal(links[0].href, 'https://x.test');
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document; else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  });
});
