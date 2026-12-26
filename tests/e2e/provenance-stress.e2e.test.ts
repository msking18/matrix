/**
 * @fileoverview 12-Category End-to-End Provenance Stress Suite (Phase 3D):
 * live edits + backfill + AST (TS/Py) + survival ROI, move/delete, post-shell rename+rewrite,
 * mixed-tool checkpoint rollback, virtual missing-file filter + disk reconcile, paths/binary/gutter.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UsageLedgerRecord } from '../../packages/shared-types/src/index.ts';
import { applyMigrations, MatrixDatabase, ProvenanceRepository } from '../../packages/storage/src/index.ts';
import { computeCodeSurvivalRoi } from '../../packages/metering/src/index.ts';
import { normalizeProvenancePath } from '../../packages/vcs-provenance/src/index.ts';
import { executeAgentTool, type ToolExecContext } from '../../apps/desktop/src/server/turns/tools/agent-tools-executor.ts';
import { reconcileWorkspaceDiskProvenance } from '../../apps/desktop/src/server/turns/runtime/shell-provenance.helper.ts';
import { rollbackCheckpointArtifacts } from '../../apps/desktop/src/server/turns/turn-revert-service.ts';
import { readWorkspaceFileLines } from '../../apps/desktop/src/server/workspace/bootstrap-helpers.ts';
import { buildMonacoBlameGutter, buildRepositoryProvenanceTreemap } from '../../apps/desktop/src/index.ts';
import { runMatrixBlameCommand } from '../../apps/cli/src/index.ts';

function makeEnv() {
  const wsDir = mkdtempSync(join(tmpdir(), 'matrix-prov-stress-'));
  const db = new MatrixDatabase(':memory:');
  applyMigrations(db);
  const provRepo = new ProvenanceRepository(db);
  const projectId = 'proj-stress', nodeId = 'node-stress';
  const makeShellSvc = () => ({
    execSandboxCommand: ({ command }: { command: string }) => {
      execFileSync(process.execPath, ['-e', command], { cwd: wsDir, stdio: 'pipe' });
      return { ok: true, decision: 'AUTO_APPROVE' as const, executed: true, command, exitCode: 0, stdout: '', stderr: '' };
    },
  });
  const ctx = (turnId: string, modelId: string, provider: 'gemini' | 'anthropic' | 'openai', ckpt: string): ToolExecContext => ({
    mode: 'project', workspaceDir: wsDir, projectId, nodeId, turnId, checkpointId: ckpt,
    provider, modelId, apiKeyId: `key-${provider}`, provRepo, checkpointedShell: new Set<string>(),
    turnService: makeShellSvc() as ToolExecContext['turnService'],
  });
  const call = (name: string, args: Record<string, unknown>) => ({ id: `call-${name}-${Math.random().toString(36).slice(2, 6)}`, name, arguments: args });
  return { wsDir, db, provRepo, projectId, ctx, call, cleanup: () => { db.close(); rmSync(wsDir, { recursive: true, force: true }); } };
}

test('Stress 1-2: Multi-turn edit shift, cost backfill, TS/Python AST, dedup Survival ROI, move_file & delete_file', async () => {
  const { wsDir, provRepo, projectId, ctx, call, cleanup } = makeEnv();
  try {
    const tsCode = 'export class Calculator {\n  add(a: number, b: number): number {\n    const total = a + b;\n    return total;\n  }\n}';
    const pyCode = 'class Player:\n    def move(self, dx, dy):\n        return (dx, dy)';

    await executeAgentTool(ctx('t-1', 'gemini-2.5-pro', 'gemini', 'ckpt-1'), call('write_file', { filePath: 'src/calc.ts', content: tsCode }));
    await executeAgentTool(ctx('t-1', 'gemini-2.5-pro', 'gemini', 'ckpt-1'), call('write_file', { filePath: 'scripts/game.py', content: pyCode }));
    provRepo.backfillTurnSpanMetadata('t-1', { totalCostUsd: 0.012, resolvedModelId: 'gemini-2.5-pro' });

    await executeAgentTool(ctx('t-2', 'claude-sonnet-4', 'anthropic', 'ckpt-2'), call('edit_file', {
      filePath: 'src/calc.ts',
      oldText: 'export class Calculator {\n  add(a: number, b: number): number {\n    const total = a + b;',
      newText: '// header 1\n// header 2\nexport class Calculator {\n  add(a: number, b: number): number {\n    const total = Math.trunc(a + b);',
    }));
    provRepo.backfillTurnSpanMetadata('t-2', { totalCostUsd: 0.024, resolvedModelId: 'claude-sonnet-4' });

    const calcSpans = provRepo.getFileSpans(projectId, 'src/calc.ts'), pySpans = provRepo.getFileSpans(projectId, 'scripts/game.py');
    const gutter = buildMonacoBlameGutter({ filePath: 'src/calc.ts', totalLines: 8, spans: calcSpans });
    assert.equal(gutter.inspectLine(1)?.modelId, 'claude-sonnet-4');
    assert.equal(gutter.inspectLine(3)?.modelId, 'gemini-2.5-pro');
    assert.equal(gutter.inspectLine(5)?.modelId, 'claude-sonnet-4');
    assert.equal(gutter.inspectLine(6)?.modelId, 'gemini-2.5-pro');
    assert.ok(calcSpans.some((s) => s.costUsd > 0 && /Calculator/.test(s.astSymbolPath ?? '')));
    assert.ok(pySpans.some((s) => s.costUsd > 0 && /Player/.test(s.astSymbolPath ?? '')));

    const mkUsage = (id: string, provider: 'gemini' | 'anthropic', modelId: string, costUsd: number): UsageLedgerRecord => ({
      id, timestamp: '2026-11-28T10:00:00.000Z', dateDay: '2026-11-28', dateMonth: '2026-11',
      projectId, conversationNodeId: 'node-stress', apiKeyId: `key-${provider}`,
      provider, requestedModelId: modelId, modelId, wasModelSwapped: false, role: 'coder',
      inputTokens: 200, outputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0,
      totalTokens: 300, costUsd, latencyMs: 120, wasDeadEnd: false,
    });
    const roi = computeCodeSurvivalRoi([mkUsage('u1', 'gemini', 'gemini-2.5-pro', 0.012), mkUsage('u2', 'anthropic', 'claude-sonnet-4', 0.024)], provRepo.listProjectSpans(projectId));
    const gemRoi = roi.find((r) => r.modelId === 'gemini-2.5-pro');
    assert.ok(gemRoi && gemRoi.survivingLines === 8 && gemRoi.survivalRate > 0 && gemRoi.survivalRate <= 1);

    await executeAgentTool(ctx('t-3', 'claude-sonnet-4', 'anthropic', 'ckpt-3'), call('move_file', { sourcePath: 'src/calc.ts', destinationPath: 'src/core/calc.ts' }));
    await executeAgentTool(ctx('t-3', 'claude-sonnet-4', 'anthropic', 'ckpt-3'), call('delete_file', { filePath: 'scripts/game.py' }));
    assert.equal(provRepo.getFileSpans(projectId, 'src/calc.ts').length, 0);
    assert.equal(provRepo.getFileSpans(projectId, 'scripts/game.py').length, 0);
    assert.ok(provRepo.getFileSpans(projectId, 'scripts/game.py', true).every((s) => s.status === 'OVERWRITTEN'));
    const movedGutter = buildMonacoBlameGutter({ filePath: 'src/core/calc.ts', totalLines: 8, spans: provRepo.getFileSpans(projectId, 'src/core/calc.ts') });
    assert.equal(movedGutter.inspectLine(1)?.modelId, 'claude-sonnet-4');
    assert.equal(movedGutter.inspectLine(3)?.modelId, 'gemini-2.5-pro');
    const tree = buildRepositoryProvenanceTreemap(provRepo.listProjectSpans(projectId), { workspaceDir: wsDir });
    assert.equal(tree.missingOnDiskCount, 0);
    assert.deepEqual(tree.directories.flatMap((d) => d.files.map((f) => f.filePath)), ['src/core/calc.ts']);
  } finally { cleanup(); }
});

test('Stress 3-4: run_shell move + import rewrite (matrix-test) and mixed-tool checkpoint rollbacks', async () => {
  const { wsDir, provRepo, projectId, ctx, call, cleanup } = makeEnv();
  try {
    const levelsPy = [
      'from items import SWORD', 'class LevelData:', '    def load_level(self, n):',
      '        base = SWORD', '        enemies = n * 2', '        boss = n % 5 == 0',
      '        return {"base": base, "enemies": enemies, "boss": boss}',
    ].join('\n');
    const itemsPy = [
      'SWORD = "iron_blade"', 'SHIELD = "oak_shield"', 'class ItemCatalog:',
      '    def get_item(self, name):', '        return {"sword": SWORD, "shield": SHIELD}.get(name)',
    ].join('\n');
    await executeAgentTool(ctx('t-4', 'gemini-2.5-pro', 'gemini', 'ckpt-4'), call('write_file', { filePath: 'levels.py', content: levelsPy }));
    await executeAgentTool(ctx('t-4', 'gemini-2.5-pro', 'gemini', 'ckpt-4'), call('write_file', { filePath: 'items.py', content: itemsPy }));

    const shellMove = [
      "const fs=require('node:fs'); fs.mkdirSync('game_data',{recursive:true});",
      "fs.renameSync('items.py','game_data/items.py'); fs.renameSync('levels.py','game_data/levels.py');",
      "const s=fs.readFileSync('game_data/levels.py','utf8').replace('from items import SWORD','from game_data.items import SWORD');",
      "fs.writeFileSync('game_data/levels.py',s,'utf8');",
    ].join(' ');
    await executeAgentTool(ctx('t-5', 'gpt-4.1', 'openai', 'ckpt-5'), call('run_shell', { command: shellMove }));

    assert.equal(provRepo.getFileSpans(projectId, 'levels.py').length, 0);
    assert.equal(provRepo.getFileSpans(projectId, 'items.py').length, 0);
    const itemsSpans = provRepo.getFileSpans(projectId, 'game_data/items.py');
    assert.ok(itemsSpans.length > 0 && itemsSpans.every((s) => s.modelId === 'gemini-2.5-pro'));
    const lvlGutter = buildMonacoBlameGutter({ filePath: 'game_data/levels.py', totalLines: 7, spans: provRepo.getFileSpans(projectId, 'game_data/levels.py') });
    assert.equal(lvlGutter.inspectLine(1)?.modelId, 'gpt-4.1');
    assert.equal(lvlGutter.inspectLine(3)?.modelId, 'gemini-2.5-pro');

    writeFileSync(join(wsDir, 'a.txt'), 'V0\n', 'utf8');
    const cMixA = ctx('t-ma', 'gpt-4.1', 'openai', 'ckpt-mix-a');
    await executeAgentTool(cMixA, call('edit_file', { filePath: 'a.txt', oldText: 'V0', newText: 'V1' }));
    await executeAgentTool(cMixA, call('run_shell', { command: "const fs=require('node:fs');fs.writeFileSync('a.txt','V2\\n');fs.writeFileSync('gen-a.txt','x');" }));
    rollbackCheckpointArtifacts(wsDir, 'ckpt-mix-a');
    assert.equal(readFileSync(join(wsDir, 'a.txt'), 'utf8'), 'V0\n');
    assert.equal(existsSync(join(wsDir, 'gen-a.txt')), false);

    writeFileSync(join(wsDir, 'b.txt'), 'V0\n', 'utf8');
    const cMixB = ctx('t-mb', 'gpt-4.1', 'openai', 'ckpt-mix-b');
    await executeAgentTool(cMixB, call('run_shell', { command: "const fs=require('node:fs');fs.writeFileSync('b.txt','V1\\n');fs.writeFileSync('gen-b.txt','y');" }));
    await executeAgentTool(cMixB, call('edit_file', { filePath: 'b.txt', oldText: 'V1', newText: 'V2' }));
    rollbackCheckpointArtifacts(wsDir, 'ckpt-mix-b');
    assert.equal(readFileSync(join(wsDir, 'b.txt'), 'utf8'), 'V0\n');
    assert.equal(existsSync(join(wsDir, 'gen-b.txt')), false);
  } finally { cleanup(); }
});

test('Stress 5-6: Virtual missing filter, explicit disk reconcile, paths, binary & >600-line read, DIRTY gutter', async () => {
  const { wsDir, provRepo, projectId, ctx, call, cleanup } = makeEnv();
  try {
    const src = ['export function alpha(): number {', '  const x = 1;', '  const y = 2;', '  return x + y;', '}'].join('\n');
    await executeAgentTool(ctx('t-6', 'gemini-2.5-pro', 'gemini', 'ckpt-6'), call('write_file', { filePath: 'src/alpha.ts', content: src }));

    mkdirSync(join(wsDir, 'src', 'moved'), { recursive: true });
    renameSync(join(wsDir, 'src', 'alpha.ts'), join(wsDir, 'src', 'moved', 'alpha2.ts'));
    writeFileSync(join(wsDir, 'src', 'moved', 'alpha2.ts'), `${src}\n// human note`, 'utf8');

    const beforeTree = buildRepositoryProvenanceTreemap(provRepo.listProjectSpans(projectId), { workspaceDir: wsDir });
    assert.equal(beforeTree.missingOnDiskCount, 1);
    assert.equal(beforeTree.directories.length, 0);
    assert.ok(provRepo.getFileSpans(projectId, 'src/alpha.ts').length > 0, 'GET treemap must not mutate SQLite');

    const rec = reconcileWorkspaceDiskProvenance({ provRepo, workspaceDir: wsDir, projectId });
    assert.equal(rec.renamed, 1);
    const movedSpans = provRepo.getFileSpans(projectId, 'src/moved/alpha2.ts');
    const gutter = buildMonacoBlameGutter({ filePath: 'src/moved/alpha2.ts', totalLines: 6, spans: movedSpans });
    assert.equal(gutter.inspectLine(1)?.modelId, 'gemini-2.5-pro');
    assert.equal(gutter.inspectLine(1)?.status, 'DIRTY');
    assert.equal(gutter.inspectLine(1)?.vcsRevisionId, null);
    assert.equal(gutter.decorations[0]?.status, 'DIRTY');
    assert.equal(gutter.inspectLine(6)?.authorType, 'HUMAN');

    const absMoved = join(wsDir, 'src', 'moved', 'alpha2.ts');
    assert.equal(normalizeProvenancePath(wsDir, absMoved), 'src/moved/alpha2.ts');
    assert.equal(normalizeProvenancePath(wsDir, '.\\src\\moved\\alpha2.ts'), 'src/moved/alpha2.ts');
    const cliBlame = runMatrixBlameCommand({
      workspaceDir: wsDir, filePath: absMoved, fileContent: readFileSync(absMoved, 'utf8'), spans: movedSpans,
    });
    assert.match(cliBlame.output, /File: src\/moved\/alpha2\.ts \(6 lines\)/);
    assert.match(cliBlame.output, /gemini-2\.5-pro/);

    writeFileSync(join(wsDir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    const binRes = readWorkspaceFileLines(wsDir, 'bin.dat', 1, []);
    assert.equal(binRes.isBinary, true);
    assert.equal(binRes.totalLines, 1);

    const bigText = Array.from({ length: 750 }, (_, i) => `export const L${i + 1} = ${i + 1};`).join('\n');
    writeFileSync(join(wsDir, 'big.ts'), bigText, 'utf8');
    const bigRes = readWorkspaceFileLines(wsDir, 'big.ts', 750, []);
    assert.equal(bigRes.isBinary, false);
    assert.equal(bigRes.truncated, false);
    assert.equal(bigRes.lines.length, 750);
    assert.equal(bigRes.totalLines, 750);
  } finally { cleanup(); }
});
