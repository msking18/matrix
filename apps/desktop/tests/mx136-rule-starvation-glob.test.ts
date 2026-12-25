/**
 * @fileoverview Regression tests for workspace rule starvation prevention,
 * prefix-cache-safe glob rule injection into `<turn_context>`, and readable
 * task scope prefixes (`my31giht:t1` instead of `node-con:t1`).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { applyMigrations, MatrixDatabase, WorkspaceTasksRepository } from '../../../packages/storage/src/index.ts';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { formatScopedRulesContext } from '../src/server/customizations/rule-frontmatter.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'mtx-starve-'));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}

describe('MX-136 Rule Starvation, Glob <turn_context> Injection & Task Prefix Polish', () => {
  it('never lets oversized USER_GLOBAL/PLUGIN rules starve WORKSPACE or On-Demand rules', () => {
    const huge = 'G'.repeat(26_000);
    const out = formatScopedRulesContext([
      { scope: 'USER_GLOBAL', sourceName: 'MATRIX.md', body: huge, frontmatter: { alwaysApply: true, globs: [], modes: [], description: '' } },
      { scope: 'WORKSPACE', sourceName: 'rules/test-rule-skill.md', body: 'RULE-SKILL-SENTINEL', frontmatter: { alwaysApply: true, globs: [], modes: [], description: 'Rule skill' } },
      { scope: 'WORKSPACE', sourceName: 'rules/test-glob.md', path: '.matrix/rules/test-glob.md', body: 'GLOB_RULE_SENTINEL', frontmatter: { alwaysApply: false, globs: ['src/**'], modes: [], description: '' } },
    ], { mode: 'project', activePaths: [] });
    assert.match(out, /RULE-SKILL-SENTINEL/);
    assert.match(out, /On-Demand Rules[\s\S]*rules\/test-glob\.md.*\[globs: src\/\*\*\]/);
    assert.doesNotMatch(out, /GLOB_RULE_SENTINEL/);
  });

  it('keeps messages[0] byte-identical and injects glob-matched rules into <turn_context>', () => {
    withTempDir((root) => {
      const homeDir = join(root, 'home');
      const wsDir = join(root, 'ws');
      mkdirSync(join(homeDir, '.matrix', 'rules'), { recursive: true });
      mkdirSync(join(wsDir, '.matrix', 'rules'), { recursive: true });
      mkdirSync(join(wsDir, 'src'), { recursive: true });
      writeFileSync(join(homeDir, '.matrix', 'MATRIX.md'), 'GLOBAL_RULE_OK\n' + 'X'.repeat(18_000), 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'rules', 'test-rule-skill.md'), '---\nalwaysApply: true\ndescription: Always rule\n---\nRULE-SKILL-SENTINEL\n', 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'rules', 'test-glob.md'), '---\nglobs: ["src/**"]\n---\nGLOB_RULE_SENTINEL\n', 'utf8');
      writeFileSync(join(wsDir, 'src', 'hello.txt'), 'hello from src\n', 'utf8');
      const scanner = new CustomizationsScanner(wsDir, { homeDir });

      const noFile = buildAgentMessages({ mode: 'project', prompt: 'Hi' }, [], { workspaceDir: wsDir, scanner, toolsEnabled: true });
      const withFile = buildAgentMessages({ mode: 'project', prompt: 'Edit', filePaths: ['src/hello.txt'] }, [], { workspaceDir: wsDir, scanner, toolsEnabled: true });

      assert.equal(withFile[0]!.content, noFile[0]!.content);
      assert.match(noFile[0]!.content, /RULE-SKILL-SENTINEL/);
      assert.match(noFile[0]!.content, /On-Demand Rules[\s\S]*rules\/test-glob\.md.*\[globs: src\/\*\*\]/);
      assert.doesNotMatch(noFile.at(-1)!.content, /GLOB_RULE_SENTINEL/);
      assert.match(withFile.at(-1)!.content, /<turn_context>[\s\S]*Active Scoped Rules[\s\S]*GLOB_RULE_SENTINEL[\s\S]*<\/turn_context>/);
    });
  });

  it('uses distinct readable node prefixes when remapping colliding task IDs', () => {
    withTempDir((dir) => {
      const db = new MatrixDatabase(join(dir, 'project.db'));
      applyMigrations(db);
      try {
        const repo = new WorkspaceTasksRepository(db);
        repo.setTasks({ projectId: 'p1', nodeId: 'node-conv-my30xewf-1', tasks: [{ id: 't1', title: 'A1' }] });
        const b = repo.setTasks({ projectId: 'p1', nodeId: 'node-conv-my31giht-2', tasks: [{ id: 't1', title: 'B1' }] });
        assert.equal(b[0]!.id, 'my31giht:t1');
      } finally {
        db.close();
      }
    });
  });
});
