/**
 * @fileoverview Tests for MX-128 & MX-129 (workspace auto-trust rules and editable global `MATRIX.md`).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { RulesManagerService } from '../src/server/customizations/rules-manager-service.ts';
import { bootstrapWorkspaceControlPlane } from '../src/server/workspace/workspace-bootstrap.ts';

describe('MX-128 & MX-129: Workspace Trust & MATRIX.md', () => {
  it('MX-128 & MX-129: NEW empty projects auto-trust while LOCAL stays untrusted, and MATRIX.md loads as editable USER_GLOBAL rule', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'matrix-mx128-'));
    const globalDb = path.join(root, 'global.db');
    const newWs = path.join(root, 'brand-new-app');
    const existingWs = path.join(root, 'existing-app');
    mkdirSync(existingWs, { recursive: true });
    writeFileSync(path.join(existingWs, 'package.json'), '{"name":"existing"}', 'utf8');

    const cp = await bootstrapWorkspaceControlPlane({ workspaceDir: existingWs, globalDbPath: globalDb });
    try {
      await cp.router.handle('project:openOrCreate', { mode: 'NEW', path: newWs, usePathAsRoot: true, initGit: false });
      assert.equal(cp.globalRegistry.vault.secrets.isWorkspaceTrusted(newWs), true);
      assert.deepEqual(cp.globalRegistry.vault.secrets.listWorkspaceVaultAllowlist(newWs), []);

      await cp.router.handle('project:openOrCreate', { mode: 'LOCAL', path: existingWs });
      assert.equal(cp.globalRegistry.vault.secrets.isWorkspaceTrusted(existingWs), false);

      const matrixHome = path.join(root, 'matrix-home');
      const rulesGlobalDir = path.join(matrixHome, 'rules');
      mkdirSync(rulesGlobalDir, { recursive: true });
      const matrixMdPath = path.join(matrixHome, 'MATRIX.md');
      writeFileSync(matrixMdPath, '# Global Matrix Rules\nAlways update memory on completion.\n', 'utf8');
      const geminiDir = path.join(root, '.gemini');
      mkdirSync(geminiDir, { recursive: true });
      const geminiMdPath = path.join(geminiDir, 'GEMINI.md');
      writeFileSync(geminiMdPath, '# Legacy Gemini Rules\nShould not be loaded.\n', 'utf8');

      const scanner = new CustomizationsScanner(existingWs, { homeDir: root, rulesGlobalDir });
      const rules = scanner.scanRules();
      const matrixRule = rules.find((r) => r.sourceName === 'MATRIX.md' && r.scope === 'USER_GLOBAL');
      assert.ok(matrixRule);
      assert.equal(matrixRule.editable, true);
      assert.equal(rules.some((r) => r.sourceName === 'GEMINI.md'), false);

      const mgr = new RulesManagerService(existingWs, { homeDir: root, rulesGlobalDir });
      const readRes = mgr.readRule({ rulePath: matrixMdPath });
      assert.equal(readRes.scope, 'USER_GLOBAL');
      assert.equal(readRes.editable, true);
      assert.ok(readRes.content.includes('Always update memory on completion.'));
      assert.throws(() => mgr.readRule({ rulePath: geminiMdPath }), /outside known rule root/);
    } finally {
      cp.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
