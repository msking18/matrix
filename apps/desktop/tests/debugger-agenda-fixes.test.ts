/**
 * @fileoverview Regression tests for provenance lostLlm recovery & trailing blank lines,
 * plugin MCP host discovery (agent-memory-mcp 16 tools + supabase_mcp), and Codex
 * session_index.jsonl title extraction + AGENTS.md preamble filtering.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyMigrations, MatrixDatabase, ProvenanceRepository } from '../../../packages/storage/src/index.ts';
import { buildMonacoBlameGutter } from '../src/features/provenance/monaco-blame-gutter.vm.ts';
import { McpRegistryService } from '../src/server/customizations/mcp-registry-service.ts';
import { scanImportSources } from '../src/server/customizations/mcp-import-wizard.helper.ts';
import { listCodexConversations, parseCodexConversation } from '../src/server/importers/codex.adapter.ts';
import { applyToolProvEvent } from '../src/server/turns/runtime/provenance-live.helper.ts';
import { reconcileWorkspaceDiskProvenance } from '../src/server/turns/runtime/shell-provenance.helper.ts';

const safeRm = (dir: string) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } };

describe('Debugger Agenda Regressions (Provenance, Plugin MCP, Codex Titles)', () => {
  it('1. Provenance recovers lostLlm spans on pass 1 and does not flag trailing EOF blank line as HUMAN', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-dbg-prov-'));
    const ws = join(root, 'ws');
    mkdirSync(join(ws, '.matrix'), { recursive: true });
    mkdirSync(join(ws, 'game_data'), { recursive: true });
    const db = new MatrixDatabase(join(ws, '.matrix', 'matrix.db'));
    applyMigrations(db);
    try {
      const provRepo = new ProvenanceRepository(db), projectId = 'proj-dbg';
      const orig = ['from models import Player', 'class Engine:', '    def init(self):', '        self.ready = True', '    def run(self):', '        return 1', ''].join('\n');
      writeFileSync(join(ws, 'engine.py'), orig, 'utf8');
      applyToolProvEvent({ workspaceDir: ws, projectId, nodeId: 'n1', turnId: 't1', provider: 'gemini', modelId: 'gemini-4-argon', provRepo }, { kind: 'edit', relPath: 'engine.py', existed: false, nextText: orig });
      // Simulate old path marked OVERWRITTEN after shell move, and new path with only a 1-line LLM edit
      provRepo.markFileSpansDeleted(projectId, 'engine.py');
      rmSync(join(ws, 'engine.py'));
      const moved = ['from .models import Player', 'class Engine:', '    def init(self):', '        self.ready = True', '    def run(self):', '        return 2', ''].join('\n');
      writeFileSync(join(ws, 'game_data/engine.py'), moved, 'utf8');
      applyToolProvEvent({ workspaceDir: ws, projectId, nodeId: 'n1', turnId: 't2', provider: 'gemini', modelId: 'gemini-4-hydrogen', provRepo }, { kind: 'edit', relPath: 'game_data/engine.py', existed: true, prevText: orig, nextText: moved });
      // Strip active spans down to only line 6 to reproduce pre-reconcile partial LLM span state
      const onlyL6 = provRepo.getFileSpans(projectId, 'game_data/engine.py').filter((s) => s.startLine === 6);
      provRepo.replaceFileSpans(projectId, 'game_data/engine.py', onlyL6);

      reconcileWorkspaceDiskProvenance({ provRepo, workspaceDir: ws, projectId });
      const active = provRepo.getFileSpans(projectId, 'game_data/engine.py');
      assert.ok(active.length > 0);
      assert.equal(active.filter((s) => s.authorType === 'HUMAN').length, 0, 'pass 1 recovers lostLlm without writing HUMAN spans');

      const lines = moved.split('\n');
      const gutter = buildMonacoBlameGutter({ filePath: 'game_data/engine.py', totalLines: lines.length, spans: active, lines });
      assert.ok(gutter.decorations.every((d) => d.authorType === 'LLM'), 'trailing empty EOF line inherits LLM attribution');
    } finally { db.close(); safeRm(root); }
  });

  it('2. scanImportSources discovers plugin mcp_config.json and merges cached agent-memory-mcp tools without passive registry merge', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-dbg-mcp-'));
    const ws = join(root, 'ws'), home = join(root, 'home');
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(home, '.gemini', 'config', 'plugins', 'agent-memory'), { recursive: true });
    mkdirSync(join(home, '.gemini', 'config', 'plugins', 'supabase'), { recursive: true });
    mkdirSync(join(home, '.gemini', 'antigravity', 'mcp', 'agent-memory_agent-memory-mcp'), { recursive: true });
    mkdirSync(join(home, '.gemini', 'antigravity', 'mcp', 'supabase_mcp'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'config', 'plugins', 'agent-memory', 'mcp_config.json'), JSON.stringify({
      mcpServers: { 'agent-memory-mcp': { command: 'node', args: ['--no-warnings', '/mock/index.js'] } },
    }));
    writeFileSync(join(home, '.gemini', 'config', 'plugins', 'supabase', 'mcp_config.json'), JSON.stringify({
      mcpServers: { mcp: { serverUrl: 'https://mcp.supabase.com/mcp' } },
    }));
    for (const name of ['check_memory_status', 'save_project_memory', 'delete_memory_node', 'search_global_knowledge']) {
      writeFileSync(join(home, '.gemini', 'antigravity', 'mcp', 'agent-memory_agent-memory-mcp', `${name}.json`), JSON.stringify({ name, description: `Tool ${name}`, inputSchema: { type: 'object', properties: {} } }));
    }
    writeFileSync(join(home, '.gemini', 'antigravity', 'mcp', 'supabase_mcp', 'list_tables.json'), JSON.stringify({ name: 'list_tables', description: 'List tables', inputSchema: { type: 'object', properties: {} } }));
    try {
      assert.deepEqual(new McpRegistryService(ws, { homeDir: home, mcpGlobalPath: join(root, 'matrix-mcp.json') }).listCatalog(), []);
      const candidates = scanImportSources({ homeDir: home, workspaceDir: ws });
      const mem = candidates.find((s) => s.serverId === 'agent-memory-mcp');
      assert.ok(mem, 'agent-memory-mcp present');
      assert.equal(mem.command, 'node');
      assert.equal(mem.manualTools?.length, 4, 'all cached plugin tools merged onto agent-memory-mcp');
      assert.equal(candidates.find((s) => s.serverId === 'agent-memory_agent-memory-mcp'), undefined, 'no duplicate cache-only entry');
      const supa = candidates.find((s) => s.serverId === 'supabase_mcp');
      assert.equal(supa?.url, 'https://mcp.supabase.com/mcp');
    } finally { safeRm(root); }
  });

  it('3. Codex adapter reads session_index.jsonl thread_name and filters AGENTS.md user preambles', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-dbg-codex-'));
    const codexHome = join(root, '.codex'), sessDir = join(codexHome, 'sessions', '2026', '11', '29');
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(codexHome, 'session_index.jsonl'), `${JSON.stringify({ id: 'cx-title-1', thread_name: 'Verify Matrix conversation imports', updated_at: '2026-11-29T14:21:38Z' })}\n`);
    const filePath = join(sessDir, 'rollout-cx-title-1.jsonl');
    writeFileSync(filePath, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-11-29T14:20:00Z', payload: { id: 'cx-title-1', model: 'gpt-6-luna', cwd: 'D:\\ws\\matrix-test-2' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-29T14:20:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\n# STEP 0: THE CONFIDENCE GATE' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-29T14:20:02Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'this project tests Matrix imports' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-29T14:20:03Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Ready to test.' }] } }),
    ].join('\n'));
    try {
      const listed = listCodexConversations({ codexDir: join(codexHome, 'sessions') });
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.title, 'Verify Matrix conversation imports');
      const parsed = parseCodexConversation(filePath);
      assert.equal(parsed.title, 'Verify Matrix conversation imports');
      assert.equal(parsed.nodes[0]!.turns.length, 2, 'AGENTS.md injected preamble filtered out');
      assert.equal(parsed.nodes[0]!.turns[0]!.content, 'this project tests Matrix imports');
    } finally { safeRm(root); }
  });
});
