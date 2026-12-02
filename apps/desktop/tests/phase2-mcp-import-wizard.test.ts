/**
 * @fileoverview Phase 2 Task 1 TDD tests: removes CORE_MCP_SERVERS stubs and passive
 * host scanning; validates multi-host Import Wizard scanning, JSON parsing, and selective import.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpRegistryService } from '../src/server/customizations/mcp-registry-service.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import {
  importSelectedMcpServers,
  parseRawMcpJson,
  sanitizeImportCandidate,
  scanImportSources,
} from '../src/server/customizations/mcp-import-wizard.helper.ts';
import { createMcpIpcHandlers } from '../src/server/ipc/mcp-ipc-handlers.ts';
import { ALLOWED_DESKTOP_IPC_CHANNELS } from '../src/preload/preload-bridge.ts';

const safeRm = (dir: string) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } };

function setupMockHosts(home: string, ws: string): void {
  mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity', 'mcp_config.json'), JSON.stringify({
    mcpServers: { 'ag-memory': { command: 'node', args: ['/ag/index.js'], env: { LOG_LEVEL: 'info' } } },
  }));
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    mcpServers: { 'claude-gh': { command: 'npx', args: ['-y', '@mcp/github'], env: { GITHUB_TOKEN: 'ghp_secret1234567890' } } },
  }));
  const claudeDir = process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'Claude')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude')
      : join(home, '.config', 'Claude');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, 'claude_desktop_config.json'), JSON.stringify({
    mcpServers: { 'claude-fs': { command: 'npx', args: ['-y', '@mcp/filesystem', ws] } },
  }));
  mkdirSync(join(home, '.cursor'), { recursive: true });
  writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { 'cursor-docs': { url: 'https://docs.cursor.example/mcp' } } }));
  mkdirSync(join(ws, '.vscode'), { recursive: true });
  writeFileSync(join(ws, '.vscode', 'mcp.json'), JSON.stringify({
    servers: { 'vscode-sse': { type: 'sse', url: 'https://vscode.example/sse', headers: { Authorization: 'Bearer tok_abc123' } } },
  }));
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.codex-toml]\ncommand = "uvx"\nargs = ["mcp-server-sqlite", "--db", "test.db"]\n\n[mcp_servers.codex-toml.env]\nOPENAI_API_KEY = "sk-test-secret-999"\n');
  writeFileSync(join(home, '.codex', 'config.json'), JSON.stringify({ mcpServers: { 'codex-json': { command: 'python', args: ['-m', 'mcp_tool'] } } }));
}

describe('Phase 2 Task 1: Matrix-Native MCP Registry & Multi-Host Import Wizard', () => {
  it('1. fresh McpRegistryService returns [] with empty ~/.matrix/mcp.json even when host configs exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-t1-'));
    const home = join(root, 'home'), ws = join(root, 'ws');
    mkdirSync(join(home, '.matrix'), { recursive: true });
    mkdirSync(ws, { recursive: true });
    const mcpGlobalPath = join(home, '.matrix', 'mcp.json');
    writeFileSync(mcpGlobalPath, JSON.stringify({ version: 1, mcpServers: {} }));
    setupMockHosts(home, ws);

    const reg = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath });
    try {
      assert.deepEqual(reg.listCatalog(), []);
    } finally {
      reg.dispose();
      safeRm(root);
    }
  });

  it('2. scanImportSources discovers all 5 host sources and flags inline secrets accurately', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-t2-'));
    const home = join(root, 'home'), ws = join(root, 'ws');
    mkdirSync(home, { recursive: true });
    mkdirSync(ws, { recursive: true });
    setupMockHosts(home, ws);

    try {
      const candidates = scanImportSources({ homeDir: home, workspaceDir: ws });
      const byKey = new Map(candidates.map((c) => [`${c.source}:${c.serverId}`, c]));

      assert.equal(byKey.get('antigravity:ag-memory')?.hasInlineSecrets, false);
      assert.equal(byKey.get('claude-desktop:claude-gh')?.hasInlineSecrets, true);
      assert.ok(byKey.has('claude-desktop:claude-fs'));
      assert.equal(byKey.get('cursor:cursor-docs')?.transport, 'streamable-http');
      assert.equal(byKey.get('vscode:vscode-sse')?.transport, 'sse');
      assert.equal(byKey.get('vscode:vscode-sse')?.hasInlineSecrets, true);
      assert.equal(byKey.get('codex:codex-toml')?.command, 'uvx');
      assert.deepEqual(byKey.get('codex:codex-toml')?.args, ['mcp-server-sqlite', '--db', 'test.db']);
      assert.equal(byKey.get('codex:codex-toml')?.hasInlineSecrets, true);
      assert.equal(byKey.get('codex:codex-json')?.hasInlineSecrets, false);
    } finally {
      safeRm(root);
    }
  });

  it('3. parseRawMcpJson normalizes both { mcpServers } and VS Code { servers } payloads', () => {
    const standard = parseRawMcpJson(JSON.stringify({
      mcpServers: {
        'raw-stdio': { command: 'npx', args: ['-y', '@org/srv'], env: { API_TOKEN: 'tok_raw_123' } },
      },
    }));
    assert.equal(standard.length, 1);
    assert.equal(standard[0]!.serverId, 'raw-stdio');
    assert.equal(standard[0]!.transport, 'stdio');
    assert.deepEqual(standard[0]!.envKeys, ['API_TOKEN']);
    assert.equal(standard[0]!.hasInlineSecrets, true);

    const vscode = parseRawMcpJson(JSON.stringify({
      servers: {
        'vs-http': { url: 'https://api.example.com/mcp' },
      },
    }));
    assert.equal(vscode.length, 1);
    assert.equal(vscode[0]!.serverId, 'vs-http');
    assert.equal(vscode[0]!.transport, 'streamable-http');
    assert.equal(vscode[0]!.hasInlineSecrets, false);
  });

  it('4. importSelectedMcpServers writes only selected servers and lets selectedIds override selected:false with dedupe', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-t4-'));
    const home = join(root, 'home'), ws = join(root, 'ws');
    mkdirSync(home, { recursive: true }); mkdirSync(ws, { recursive: true });
    const mcpGlobalPath = join(home, '.matrix', 'mcp.json');
    setupMockHosts(home, ws);

    const reg = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath });
    try {
      const candidates = scanImportSources({ homeDir: home, workspaceDir: ws }, reg);
      const selected = candidates
        .filter((c) => c.serverId === 'ag-memory' || c.serverId === 'codex-json' || c.serverId === 'cursor-docs')
        .map((c) => (c.serverId === 'cursor-docs' ? { ...c, selected: false } : { ...c, selected: true }));

      const res = importSelectedMcpServers(reg, selected, { scope: 'global' });
      assert.deepEqual(res.importedIds.sort(), ['ag-memory', 'codex-json']);
      assert.equal(existsSync(mcpGlobalPath), true);

      const disk = JSON.parse(readFileSync(mcpGlobalPath, 'utf8')) as { mcpServers: Record<string, unknown> };
      assert.deepEqual(Object.keys(disk.mcpServers).sort(), ['ag-memory', 'codex-json']);
      assert.deepEqual(reg.listCatalog().map((s) => s.serverId).sort(), ['ag-memory', 'codex-json']);

      const reScanned = scanImportSources({ homeDir: home, workspaceDir: ws }, reg);
      const agExisting = reScanned.find((c) => c.serverId === 'ag-memory');
      assert.equal(agExisting?.alreadyConfigured, true);
      assert.equal(agExisting?.selected, false);
      const overrideRes = importSelectedMcpServers(reg, [agExisting!, agExisting!], { scope: 'global', selectedIds: ['ag-memory'] });
      assert.deepEqual(overrideRes.importedIds, ['ag-memory']);
    } finally { reg.dispose(); safeRm(root); }
  });

  it('5. strips plaintext env/headers from mcp:scanImportSources and recovers them server-side in mcp:importServers', async () => {
    for (const ch of ['mcp:scanImportSources', 'mcp:parseImportJson', 'mcp:importServers'] as const) {
      assert.equal(ALLOWED_DESKTOP_IPC_CHANNELS.has(ch), true, `${ch} allowlisted`);
    }
    const root = mkdtempSync(join(tmpdir(), 'matrix-p2-t5-'));
    const home = join(root, 'home'), ws = join(root, 'ws');
    mkdirSync(home, { recursive: true }); mkdirSync(ws, { recursive: true });
    setupMockHosts(home, ws);
    const mcpGlobalPath = join(home, '.matrix', 'mcp.json');
    const regDb = new GlobalRegistryService({ globalDbPath: ':memory:', masterPassphrase: 'p2-t5' });
    const reg = new McpRegistryService(ws, { homeDir: home, mcpGlobalPath, globalVault: regDb.vault });
    try {
      const rawCand = scanImportSources({ homeDir: home, workspaceDir: ws }).find((c) => c.serverId === 'claude-gh')!;
      const san = sanitizeImportCandidate(rawCand);
      assert.equal('env' in san, false);
      assert.equal('headers' in san, false);
      assert.deepEqual(san.envKeys, ['GITHUB_TOKEN']);
      assert.equal(san.hasInlineSecrets, true);

      const ipc = createMcpIpcHandlers({ getRuntime: () => ({ hasWorkspace: false, workspaceDir: ws, mcpRegistry: reg } as any), globalRegistry: regDb });
      const scanned = await ipc['mcp:scanImportSources'](undefined);
      assert.ok(scanned.candidates.some((c) => c.serverId === 'vscode-sse'));
      for (const c of scanned.candidates) {
        assert.equal('env' in c, false);
        assert.equal('headers' in c, false);
      }
      const scannedJson = JSON.stringify(scanned);
      assert.equal(scannedJson.includes('ghp_secret1234567890'), false);
      assert.equal(scannedJson.includes('Bearer tok_abc123'), false);
      assert.equal(scannedJson.includes('sk-test-secret-999'), false);

      await assert.rejects(() => ipc['mcp:importServers']({ scope: 'global', candidates: scanned.candidates, selectedIds: ['claude-gh'], migrateSecrets: false }), /plaintext|secret|vault/i);
      const hostImp = await ipc['mcp:importServers']({ scope: 'global', candidates: scanned.candidates, selectedIds: ['claude-gh', 'vscode-sse'] });
      assert.deepEqual(hostImp.importedIds.sort(), ['claude-gh', 'vscode-sse']);
      const savedDisk = JSON.parse(readFileSync(mcpGlobalPath, 'utf8')) as { mcpServers: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }> };
      assert.equal(savedDisk.mcpServers['claude-gh']?.env?.GITHUB_TOKEN, '${vault:GITHUB_TOKEN}');
      assert.equal(savedDisk.mcpServers['vscode-sse']?.headers?.Authorization, 'Bearer ${vault:AUTHORIZATION}');
      assert.equal(await regDb.vault.secrets.getSecret('GITHUB_TOKEN'), 'ghp_secret1234567890');
      assert.equal(await regDb.vault.secrets.getSecret('AUTHORIZATION'), 'tok_abc123');

      const parsed = await ipc['mcp:parseImportJson']({ rawJson: JSON.stringify({ servers: { 'pasted-1': { url: 'https://pasted.example/mcp' } } }) });
      assert.equal(parsed.candidates[0]?.serverId, 'pasted-1');
      const imp = await ipc['mcp:importServers']({ scope: 'workspace', candidates: parsed.candidates });
      assert.deepEqual(imp.importedIds, ['pasted-1']);
      assert.equal(reg.getServer('pasted-1')?.scope, 'workspace');
      await assert.rejects(() => ipc['mcp:importServers']({ scope: 'workspace', candidates: null as any }), /candidates/i);
    } finally { reg.dispose(); regDb.close(); safeRm(root); }
  });
});
