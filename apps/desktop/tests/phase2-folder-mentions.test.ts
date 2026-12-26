/** @fileoverview Phase 2A tests for `@folder/` discovery, ASCII tree hydration, prompt stability, and turn metadata persistence. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MatrixDatabase, applyMigrations, DagRepository, TurnsRepository } from '../../../packages/storage/src/index.ts';
import { fuzzySearchWorkspaceFolders } from '../src/server/workspace/folder-search.helper.ts';
import { WorkspaceService } from '../src/server/workspace/workspace-service.ts';
import { hydrateMentionedFolders, partitionFileAndFolderPaths } from '../src/server/turns/context/folder-context.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { computeRetryBudgets } from '../src/server/turns/context/prompt-budget.ts';
import { createProjectTurnStore } from '../src/server/turns/turn-store.ts';
import { AgentTurnRunner } from '../src/server/turns/agent-turn-runner.ts';

function mkWorkspaceFixture(): { ws: string; ext: string; cleanup: () => void } {
  const ws = mkdtempSync(join(tmpdir(), 'matrix-p2a-ws-'));
  const ext = mkdtempSync(join(tmpdir(), 'matrix-p2a-ext-'));
  writeFileSync(join(ws, '.gitignore'), 'dist/\nignored-dir/\n*.log\n', 'utf8');
  for (const d of ['src/api/routes', 'src/my-api', 'src/ui', 'private/secret', 'dist/bundle', 'ignored-dir/sub', 'node_modules/pkg', '.git/objects']) {
    mkdirSync(join(ws, d), { recursive: true });
  }
  mkdirSync(join(ext, 'shared/utils'), { recursive: true });
  writeFileSync(join(ws, 'src/api/index.ts'), 'export const SECRET_CANARY_ALPHA = "DO_NOT_LEAK_CONTENT";\n'.repeat(30), 'utf8');
  writeFileSync(join(ws, 'src/api/config.json'), '{"ok":true}\n', 'utf8');
  writeFileSync(join(ws, 'src/api/routes/health.ts'), 'export const health = () => true;\n', 'utf8');
  writeFileSync(join(ws, 'src/api/debug.log'), 'ignored log\n', 'utf8');
  writeFileSync(join(ws, 'src/ui/app.ts'), 'export const app = 1;\n', 'utf8');
  writeFileSync(join(ws, 'private/secret/key.txt'), 'secret\n', 'utf8');
  writeFileSync(join(ext, 'shared/utils/fmt.ts'), 'export const fmt = (x: string) => x;\n', 'utf8');
  return {
    ws,
    ext,
    cleanup: () => {
      rmSync(ws, { recursive: true, force: true });
      rmSync(ext, { recursive: true, force: true });
    },
  };
}

describe('Phase 2A: Backend @folder/ Discovery, Hydration & Prompt Context', () => {
  it('fuzzySearchWorkspaceFolders & WorkspaceService.searchFiles respect .gitignore, excludedSubdirs, @ext/, and ranking', async () => {
    const { ws, ext, cleanup } = mkWorkspaceFixture();
    try {
      const folderCfg = { includedSubdirs: [], excludedSubdirs: ['private'], externalFolders: [ext] };
      const all = fuzzySearchWorkspaceFolders(ws, '', 50, 1200, folderCfg);
      assert.ok(all.includes('src/api') && all.includes('src/api/routes') && all.includes('src/ui'));
      assert.ok(!all.some((f) => f.startsWith('dist') || f.startsWith('ignored-dir') || f.startsWith('private') || f.includes('node_modules') || f.includes('.git')));
      assert.ok(all.some((f) => f.startsWith('@ext/') && f.endsWith('/shared/utils')), `Expected @ext/ subfolder, got: ${all.join(', ')}`);
      assert.ok(all.every((f) => !f.startsWith('./') && !f.endsWith('/') && !f.includes('\\')));

      const ranked = fuzzySearchWorkspaceFolders(ws, 'api', 10, 1200, folderCfg);
      assert.equal(ranked[0], 'src/api', 'Exact basename startsWith should rank first');
      assert.equal(ranked[1], 'src/my-api', 'Basename includes should outrank path-only match');
      assert.ok(ranked.includes('src/api/routes'));

      const svc = new WorkspaceService(ws, undefined, () => ({
        version: 1, preset: 'autonomous', permissions: { fileRead: 'allow', fileWrite: 'allow', terminalExec: 'allow', codeExec: 'allow', subAgentSpawn: 'allow' },
        folders: folderCfg, disabledRules: [], disabledSkills: [], disabledMcpServers: [], updatedAt: '',
      }));
      const legacy = svc.searchFiles('api', 20);
      assert.ok(Array.isArray(legacy), 'Default searchFiles() stays backwards-compatible string[]');
      const expanded = svc.searchFiles('api', 20, true);
      assert.ok(Array.isArray(expanded.files) && Array.isArray(expanded.folders));
      assert.equal(expanded.folders[0], 'src/api');
      const ctx = await svc.getContext();
      assert.ok(Array.isArray(ctx.workspaceFolders) && ctx.workspaceFolders.includes('src/api'));
    } finally { cleanup(); }
  });

  it('hydrateMentionedFolders builds deterministic ASCII tree + summary, respects caps, and never leaks file contents', () => {
    const { ws, ext, cleanup } = mkWorkspaceFixture();
    try {
      const folderCfg = { includedSubdirs: [], excludedSubdirs: ['private'], externalFolders: [ext] };
      const blocks = hydrateMentionedFolders(ws, ['src/api/'], folderCfg);
      assert.equal(blocks.length, 1);
      const b = blocks[0]!;
      assert.match(b, /^### @folder src\/api\/\nSummary: 3 files, 1 dirs \(extensions: \.ts: 2, \.json: 1\)\n```text\n/);
      assert.ok(b.includes('routes/') && b.includes('index.ts (') && b.includes('config.json ('));
      assert.ok(b.indexOf('routes/') < b.indexOf('config.json'), 'Directories must sort before files');
      assert.ok(!b.includes('debug.log'), 'Gitignored files must be excluded from tree');
      assert.ok(!b.includes('DO_NOT_LEAK_CONTENT'), 'File contents must NEVER be dumped');

      const depthCapped = hydrateMentionedFolders(ws, ['src/api'], folderCfg, { maxDepth: 1 });
      assert.ok(depthCapped[0]!.includes('truncated 1 entries') && !depthCapped[0]!.includes('health.ts'));

      const entryCapped = hydrateMentionedFolders(ws, ['src/api'], folderCfg, { maxEntries: 2 });
      assert.ok(entryCapped[0]!.includes('truncated'));

      const charCapped = hydrateMentionedFolders(ws, ['src'], folderCfg, { maxCharsPerFolder: 180, maxTotalChars: 180 });
      assert.ok(charCapped[0]!.length <= 180 && charCapped[0]!.includes('truncated for char budget'));

      const part = partitionFileAndFolderPaths(ws, ['src/ui', 'src/api/index.ts', 'src/api/'], ['src/ui/'], folderCfg);
      assert.deepEqual(part.files, ['src/api/index.ts']);
      assert.deepEqual(part.folders, ['src/ui', 'src/api']);
    } finally { cleanup(); }
  });

  it('buildAgentMessages keeps messages[0] byte-stable across @folder/ mentions and shrinks on HTTP 413 retry', () => {
    const { ws, cleanup } = mkWorkspaceFixture();
    try {
      for (let i = 0; i < 60; i += 1) writeFileSync(join(ws, 'src/ui', `component-${String(i).padStart(2, '0')}.ts`), `export const c${i} = ${i};\n`, 'utf8');
      const mPlain = buildAgentMessages({ mode: 'project', prompt: 'Inspect architecture' }, [], { workspaceDir: ws });
      const mFolderA = buildAgentMessages({ mode: 'project', prompt: 'Inspect api', folderPaths: ['src/api'] }, [], { workspaceDir: ws });
      const mFolderB = buildAgentMessages({ mode: 'project', prompt: 'Inspect ui', filePaths: ['src/ui'] }, [], { workspaceDir: ws });

      assert.equal(mPlain[0]!.content, mFolderA[0]!.content, 'System prompt must stay byte-stable with @folder/');
      assert.equal(mFolderA[0]!.content, mFolderB[0]!.content, 'System prompt must stay byte-stable across different folders');
      assert.equal(mFolderA[0]!.cacheBreakpoint, true);
      assert.equal(mFolderA.at(-1)!.cacheBreakpoint, true);
      assert.match(mFolderA.at(-1)!.content, /<turn_context>[\s\S]*### @folder src\/api\/[\s\S]*<\/turn_context>/);
      assert.match(mFolderB.at(-1)!.content, /<turn_context>[\s\S]*### @folder src\/ui\/[\s\S]*<\/turn_context>/);
      assert.doesNotMatch(mFolderA[0]!.content, /@folder/);

      const retry = computeRetryBudgets({ input: { mode: 'project', prompt: 'Inspect ui', folderPaths: ['src/ui'] }, limitTokens: 8000, sysLen: mFolderB[0]!.content.length, toolsActive: true });
      assert.ok(retry.maxFolderContextChars > 0 && retry.maxFolderContextChars <= 6000);
      const mShrunk = buildAgentMessages({ mode: 'project', prompt: 'Inspect ui', folderPaths: ['src/ui'] }, [], { workspaceDir: ws, maxFolderContextChars: 420 });
      assert.equal(mShrunk[0]!.content, mPlain[0]!.content);
      assert.ok(mShrunk.at(-1)!.content.length < mFolderB.at(-1)!.content.length);
      assert.ok(mShrunk.at(-1)!.content.includes('truncated for char budget'));
    } finally { cleanup(); }
  });

  it('persists kind:"folder" and kind:"file" mention metadata on userTurn without duplicates', async () => {
    const db = new MatrixDatabase(':memory:');
    applyMigrations(db);
    try {
      const dagRepo = new DagRepository(db);
      const turnsRepo = new TurnsRepository(db);
      const now = new Date().toISOString();
      dagRepo.createNode({ id: 'node-1', projectId: 'proj-1', parentNodeId: null, nodeType: 'ROOT', title: 'Root', role: 'planner', activeProvider: 'gemini', activeModelId: 'gemini-2.5-pro', memoryNodeIds: [], status: 'IDLE', createdAt: now });

      const store = createProjectTurnStore(turnsRepo, { projectId: 'proj-1', nodeId: 'node-1' });
      const saved = store.createTurn({ role: 'user', status: 'COMPLETED', provider: 'gemini', modelId: 'gemini-2.5-pro', content: 'hi', attachments: [{ kind: 'folder', name: 'src/api', path: 'src/api' }] });
      assert.equal(saved.attachments[0]?.kind, 'folder');

      const runner = new AgentTurnRunner({
        globalRegistry: { vault: {}, settings: { getGlobalSettings: () => ({ localRuntimeUrls: {} }) } } as never,
        getActiveWorkspace: () => ({
          workspaceDir: tmpdir(), projectId: 'proj-1', dagRepo, turnsRepo,
          getSettings: () => ({ sandboxMode: 'AUTO', orchestration: {} } as never),
        } as never),
      });
      const res = await runner.startTurn({
        mode: 'project', nodeId: 'node-1', prompt: 'Review @src/api/',
        attachments: [{ kind: 'file', name: 'index.ts', path: 'src/api/index.ts', sizeBytes: 42 }],
        filePaths: ['src/api/index.ts', 'src/ui/app.ts'],
        folderPaths: ['src/api/', 'src/api', 'src/ui'],
      });
      assert.equal(res.status, 'STARTED');
      if (res.runId) runner.abortRun(res.runId);
      await new Promise((r) => setTimeout(r, 30));
      const persistedUser = turnsRepo.listNodeTranscript('node-1').find((t) => t.id === res.userTurnId);
      assert.ok(persistedUser);
      assert.deepEqual(
        persistedUser.attachments.map((a) => `${a.kind}:${a.path ?? a.name}`),
        ['file:src/api/index.ts', 'file:src/ui/app.ts', 'folder:src/api', 'folder:src/ui'],
      );
    } finally { db.close(); }
  });
});
