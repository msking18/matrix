/**
 * @fileoverview Wave 2 tests: Frontmatter-scoped Markdown rules, binary Clarify-Before-Editing gate,
 * and pluggable memoryBackend ('builtin' | 'mcp' | 'none') + agMemoryAutoHydrate wiring.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { formatScopedRulesContext, parseRuleFrontmatter } from '../src/server/customizations/rule-frontmatter.helper.ts';
import { openOrCreateProjectWorkspace } from '../src/server/project/project-init-helper.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';
import { getModeToolDefinitions } from '../src/server/turns/agent-tools-defs.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { WorkspaceService } from '../src/server/workspace/workspace-service.ts';

function withTempDir(prefix: string, fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe('Wave 2: Frontmatter Rules, Binary Clarify Gate & Pluggable Memory Backend', () => {
  it('parses plain .md as alwaysApply:true and glob/description frontmatter as alwaysApply:false', () => {
    const plain = parseRuleFrontmatter('# Plain Rule\nAlways follow this.');
    assert.equal(plain.frontmatter.alwaysApply, true);
    assert.deepEqual(plain.frontmatter.globs, []);
    assert.equal(plain.body, '# Plain Rule\nAlways follow this.');

    const globbed = parseRuleFrontmatter('---\nglobs: ["src/api/**", "tests/*.ts"]\nmodes: [project, swarm]\ndescription: API conventions\n---\nUse strict DTOs.');
    assert.equal(globbed.frontmatter.alwaysApply, false);
    assert.deepEqual(globbed.frontmatter.globs, ['src/api/**', 'tests/*.ts']);
    assert.deepEqual(globbed.frontmatter.modes, ['project', 'swarm']);
    assert.equal(globbed.frontmatter.description, 'API conventions');
    assert.equal(globbed.body.trim(), 'Use strict DTOs.');
  });

  it('formats scoped rules without 800-char truncation and activates glob/mode/on-demand rules properly', () => {
    const longBody = 'A'.repeat(1200);
    const rules = [
      { scope: 'WORKSPACE', sourceName: 'rules/long.md', path: '.matrix/rules/long.md', body: longBody, frontmatter: { alwaysApply: true, globs: [], modes: [], description: '' } },
      { scope: 'WORKSPACE', sourceName: 'rules/api.md', path: '.matrix/rules/api.md', body: 'API_RULE_BODY', frontmatter: { alwaysApply: false, globs: ['src/api/**'], modes: ['project'], description: 'API rules' } },
      { scope: 'WORKSPACE', sourceName: 'rules/ui.md', path: '.matrix/rules/ui.md', body: 'UI_RULE_BODY', frontmatter: { alwaysApply: false, globs: ['src/ui/**'], modes: ['project'], description: 'UI component rules' } },
      { scope: 'WORKSPACE', sourceName: 'rules/swarm.md', path: '.matrix/rules/swarm.md', body: 'SWARM_ONLY_BODY', frontmatter: { alwaysApply: true, globs: [], modes: ['swarm'], description: '' } },
    ];

    const out = formatScopedRulesContext(rules, { mode: 'project', activePaths: ['src/api/users.ts'] });
    assert.match(out, new RegExp(`A{1200}`)); // No 800-char silent truncation
    assert.match(out, /API_RULE_BODY/); // Glob matched
    assert.doesNotMatch(out, /UI_RULE_BODY/); // Glob did not match -> listed as on-demand
    assert.match(out, /On-Demand Rules[\s\S]*rules\/ui\.md.*UI component rules/);
    assert.doesNotMatch(out, /SWARM_ONLY_BODY/); // Mode excluded
  });

  it('uses binary Clarify-Before-Editing prompt without percentage math and respects memoryBackend=mcp|none', () => {
    const msgsDefault = buildAgentMessages({ mode: 'project', prompt: 'Hello' }, [], {
      confidenceGate: { enabled: true, thresholdPct: 95 },
      includeBuiltinMemory: true,
    });
    assert.match(msgsDefault[0]!.content, /Clarify Before Editing:/);
    assert.doesNotMatch(msgsDefault[0]!.content, /0-100%|95%/);
    assert.match(msgsDefault[0]!.content, /search_memory/);

    const msgsMcp = buildAgentMessages({ mode: 'project', prompt: 'Hello' }, [], {
      confidenceGate: { enabled: false, thresholdPct: 95 },
      includeBuiltinMemory: false,
    });
    assert.doesNotMatch(msgsMcp[0]!.content, /Clarify Before Editing:/);
    assert.doesNotMatch(msgsMcp[0]!.content, /search_memory|save_project_memory|record_dead_end/);

    const builtinTools = getModeToolDefinitions('project', { includeBuiltinMemory: true }).map((t) => t.name);
    assert.ok(builtinTools.includes('search_memory') && builtinTools.includes('save_project_memory'));

    const mcpTools = getModeToolDefinitions('project', { includeBuiltinMemory: false }).map((t) => t.name);
    assert.equal(mcpTools.includes('search_memory'), false);
    assert.equal(mcpTools.includes('save_project_memory'), false);
    assert.equal(mcpTools.includes('get_file_memories'), false);
    assert.equal(mcpTools.includes('check_dead_ends'), false);
    assert.equal(mcpTools.includes('record_dead_end'), false);
    assert.ok(mcpTools.includes('call_mcp_tool'));
  });

  it('skips .ag-memory-mcp disk initialization and scanner reads when memoryBackend !== builtin or agMemoryAutoHydrate is false', async () => {
    await withTempDir('mtx-w2-mem-', async (root) => {
      const wsDir = join(root, 'proj');
      const agDir = join(root, 'ag-data');
      const globalDbPath = join(root, 'global.db');
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(join(wsDir, 'package.json'), '{"name":"demo"}', 'utf8');

      const reg = new GlobalRegistryService({ globalDbPath });
      try {
        reg.settings.updateGlobalSettings({ memoryBackend: 'mcp' });
        const wsSvc = new WorkspaceService(wsDir, () => reg.settings.getGlobalSettings());
        await openOrCreateProjectWorkspace(wsSvc, { mode: 'LOCAL', path: wsDir }, undefined, agDir);
        assert.equal(existsSync(join(agDir, 'stores')), false);

        const scanner = new CustomizationsScanner(wsDir, { agMemoryDataDir: agDir, getMemoryBackend: () => 'mcp' });
        const mem = scanner.readMemoryAndDeadEnds();
        assert.equal(mem.initialized, false);
        assert.deepEqual(mem.architectureNodes, []);

        // Now test builtin + agMemoryAutoHydrate: false
        reg.settings.updateGlobalSettings({ memoryBackend: 'builtin', agMemoryAutoHydrate: false });
        await openOrCreateProjectWorkspace(wsSvc, { mode: 'LOCAL', path: wsDir }, undefined, agDir);
        assert.equal(existsSync(join(agDir, 'stores')), false);
      } finally {
        reg.close();
      }
    });
  });
});
