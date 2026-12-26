/**
 * @fileoverview MX-136 verification tests: rules (global + local + glob-only on-demand),
 * available skills & MCP indexes in main agent and sub-agent system prompts,
 * deterministic prefix-cache stability, eager MCP tool attachment on sub-agents,
 * and `load_skill` mode/disable enforcement.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { SkillsManagerService } from '../src/server/customizations/skills-manager-service.ts';
import { formatScopedRulesContext, parseRuleFrontmatter } from '../src/server/customizations/rule-frontmatter.helper.ts';
import { buildSubAgentContext } from '../src/server/subagents/subagent-context.helper.ts';
import { executeAgentTool } from '../src/server/turns/tools/agent-tools-executor.ts';
import type { McpServerMeta, McpToolRegistryLike } from '../src/server/turns/tools/agent-tools-mcp.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';

function withTempFixture(fn: (ctx: { root: string; homeDir: string; wsDir: string; scanner: CustomizationsScanner; skillsManager: SkillsManagerService; mcpRegistry: McpToolRegistryLike }) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'mtx-mx136-'));
  const homeDir = join(root, 'home');
  const wsDir = join(root, 'ws');
  mkdirSync(join(homeDir, '.matrix', 'rules'), { recursive: true });
  mkdirSync(join(homeDir, '.matrix', 'skills', 'global-deploy'), { recursive: true });
  mkdirSync(join(wsDir, '.matrix', 'rules'), { recursive: true });
  mkdirSync(join(wsDir, '.matrix', 'skills', 'ws-schema'), { recursive: true });
  mkdirSync(join(wsDir, '.matrix', 'skills', 'ws-disabled'), { recursive: true });

  // Global & workspace rules
  writeFileSync(join(homeDir, '.matrix', 'MATRIX.md'), '# Global Matrix Rule\nALWAYS_GLOBAL_MATRIX\n', 'utf8');
  writeFileSync(join(homeDir, '.matrix', 'rules', 'security.md'), '# Security\nALWAYS_GLOBAL_SEC\n', 'utf8');
  writeFileSync(join(wsDir, 'AGENTS.md'), '# Local Agents\nALWAYS_LOCAL_AGENTS\n', 'utf8');
  writeFileSync(
    join(wsDir, '.matrix', 'rules', 'glob-only.md'),
    '---\nglobs: ["src/db/**"]\n---\nDB_GLOB_RULE_BODY\n',
    'utf8',
  );
  writeFileSync(
    join(wsDir, '.matrix', 'rules', 'disabled-rule.md'),
    '# Disabled\nSHOULD_NOT_APPEAR_RULE\n',
    'utf8',
  );

  // Global & workspace skills
  writeFileSync(
    join(homeDir, '.matrix', 'skills', 'global-deploy', 'SKILL.md'),
    '---\nname: global-deploy\ndescription: Deploy services safely to staging and prod.\n---\n# Deploy Steps\nRun verify first.\n',
    'utf8',
  );
  writeFileSync(
    join(wsDir, '.matrix', 'skills', 'ws-schema', 'SKILL.md'),
    '---\nname: ws-schema\ndescription: Validate workspace SQLite schema migrations.\n---\n# Schema Guide\nCheck foreign keys.\n',
    'utf8',
  );
  writeFileSync(
    join(wsDir, '.matrix', 'skills', 'ws-disabled', 'SKILL.md'),
    '---\nname: ws-disabled\ndescription: Should never appear when disabled.\n---\n# Disabled Skill\n',
    'utf8',
  );

  const servers: McpServerMeta[] = [
    {
      serverId: 'zeta-lazy',
      transport: 'stdio',
      mode: 'lazy',
      enabled: true,
      scope: 'global',
      pinnedTools: [
        { name: 'read_item', mode: 'lazy', description: 'Read item' },
        { name: 'delete_item', mode: 'lazy', description: 'Delete item' },
      ],
    },
    {
      serverId: 'alpha-eager',
      transport: 'http',
      mode: 'eager',
      enabled: true,
      scope: 'global',
      pinnedTools: [
        { name: 'search_docs', mode: 'eager', description: 'Search docs' },
      ],
    },
    {
      serverId: 'ws-only-mcp',
      transport: 'stdio',
      mode: 'lazy',
      enabled: true,
      scope: 'workspace',
      pinnedTools: [
        { name: 'ws_ping', mode: 'lazy', description: 'Ping workspace' },
      ],
    },
    {
      serverId: 'off-mcp',
      transport: 'stdio',
      mode: 'lazy',
      enabled: false,
      scope: 'global',
      pinnedTools: [
        { name: 'off_tool', mode: 'lazy', description: 'Off tool' },
      ],
    },
  ];
  const mcpRegistry: McpToolRegistryLike = {
    listCatalog: () => servers,
    getServer: (id) => servers.find((s) => s.serverId === id) ?? null,
  };

  const scanner = new CustomizationsScanner(wsDir, { homeDir });
  const skillsManager = new SkillsManagerService(wsDir, { homeDir });

  return Promise.resolve(fn({ root, homeDir, wsDir, scanner, skillsManager, mcpRegistry })).finally(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe('MX-136: Rules, Skills, and MCP Discovery & Scoping', () => {
  it('surfaces enabled skills & MCP servers deterministically in main agent system prompt', async () => {
    await withTempFixture(({ wsDir, scanner, skillsManager, mcpRegistry }) => {
      const wsSettings = {
        disabledSkills: ['workspace:ws-disabled'],
        disabledMcpTools: ['zeta-lazy::delete_item'],
        disabledRules: ['WORKSPACE:rules/disabled-rule.md'],
      };
      const msgsPlain = buildAgentMessages({ mode: 'project', prompt: 'Check the DB schema' }, [], {
        workspaceDir: wsDir, scanner, skillsManager, toolsEnabled: true, workspaceSettings: wsSettings,
      });
      const msgs1 = buildAgentMessages({ mode: 'project', prompt: 'Check the DB schema' }, [], {
        workspaceDir: wsDir, scanner, skillsManager, mcpRegistry, toolsEnabled: true, workspaceSettings: wsSettings,
      });
      const msgs2 = buildAgentMessages({ mode: 'project', prompt: 'Check the DB schema' }, [], {
        workspaceDir: wsDir, scanner, skillsManager, mcpRegistry, toolsEnabled: true, workspaceSettings: wsSettings,
      });
      const sys = msgs1[0]!.content;
      const userTurn = msgs1.at(-1)!.content;

      // Deterministic prefix-cache stability (messages[0] byte-identical across calls; bare user turn)
      assert.equal(sys, msgs2[0]!.content);
      assert.doesNotMatch(msgsPlain[0]!.content, /Available MCP Servers/);

      // Skills index in system prompt
      assert.match(sys, /Available Skills \(if a skill matches the current task, call load_skill\(name\)/);
      assert.match(sys, /- global-deploy \(global\): Deploy services safely/);
      assert.match(sys, /- ws-schema \(workspace\): Validate workspace SQLite schema/);
      assert.doesNotMatch(sys, /ws-disabled/);
      assert.ok(sys.indexOf('global-deploy') < sys.indexOf('ws-schema'), 'skills should be ordinally sorted');

      // Static MCP index cached in system prompt (lazy + eager, excluding disabled server/tool)
      assert.match(sys, /Available MCP Servers/);
      assert.match(sys, /- alpha-eager \(eager\): search_docs/);
      assert.match(sys, /- zeta-lazy \(lazy\): read_item/);
      assert.match(sys, /- ws-only-mcp \(lazy\): ws_ping/);
      assert.doesNotMatch(sys, /delete_item/);
      assert.doesNotMatch(sys, /off-mcp/);
      assert.ok(sys.indexOf('alpha-eager') < sys.indexOf('ws-only-mcp'), 'MCP servers should be ordinally sorted');
      assert.doesNotMatch(userTurn, /<turn_context>/, 'routine turn without mentions/tasks should stay bare for cache stability');

      // Quick Chat mode omits workspace skills, workspace MCP servers, and workspace rules
      const impMsgs = buildAgentMessages({ mode: 'quick_chat', prompt: 'Hi' }, [], {
        workspaceDir: wsDir, scanner, skillsManager, mcpRegistry, toolsEnabled: true, workspaceSettings: wsSettings,
      });
      const impSys = impMsgs[0]!.content;
      const impTurn = impMsgs.at(-1)!.content;
      assert.match(impSys, /- global-deploy \(global\)/);
      assert.doesNotMatch(impSys, /ws-schema/);
      assert.match(impSys, /- alpha-eager \(eager\)/);
      assert.doesNotMatch(impSys, /ws-only-mcp/);
      assert.doesNotMatch(impTurn, /ws-only-mcp/);
      assert.match(impSys, /ALWAYS_GLOBAL_MATRIX/);
      assert.doesNotMatch(impSys, /ALWAYS_LOCAL_AGENTS/);
    });
  });

  it('keeps glob-only rules without description as on-demand and activates them on glob match', async () => {
    await withTempFixture(({ wsDir, scanner, skillsManager, mcpRegistry }) => {
      const parsed = parseRuleFrontmatter('---\nglobs: ["src/db/**"]\n---\nDB_GLOB_RULE_BODY\n');
      assert.equal(parsed.frontmatter.alwaysApply, false);
      assert.equal(parsed.frontmatter.description, '');

      const rules = scanner.scanRules().filter((r) => r.sourceName !== 'rules/disabled-rule.md');
      const noFilesOut = formatScopedRulesContext(rules, { mode: 'project', activePaths: [] });
      assert.doesNotMatch(noFilesOut, /DB_GLOB_RULE_BODY/);
      assert.match(noFilesOut, /On-Demand Rules[\s\S]*rules\/glob-only\.md.*\[globs: src\/db\/\*\*\]/);

      const matchOut = formatScopedRulesContext(rules, { mode: 'project', activePaths: ['src/db/schema.ts'] });
      assert.match(matchOut, /DB_GLOB_RULE_BODY/);

      // Full prompt priority order & disabled-rule exclusion
      const sys = buildAgentMessages({ mode: 'project', prompt: 'Inspect files' }, [], {
        workspaceDir: wsDir, scanner, skillsManager, mcpRegistry, toolsEnabled: true,
        workspaceSettings: { disabledRules: ['WORKSPACE:rules/disabled-rule.md'] },
      })[0]!.content;
      assert.match(sys, /ALWAYS_GLOBAL_MATRIX/);
      assert.match(sys, /ALWAYS_GLOBAL_SEC/);
      assert.match(sys, /ALWAYS_LOCAL_AGENTS/);
      assert.doesNotMatch(sys, /SHOULD_NOT_APPEAR_RULE/);
      assert.match(sys, /rules\/glob-only\.md.*\[globs: src\/db\/\*\*\]/);
    });
  });

  it('gives sub-agents mode-scoped rules, skills/MCP indexes, and eager MCP tools', async () => {
    await withTempFixture(({ wsDir, scanner, skillsManager, mcpRegistry }) => {
      const ac = new AbortController();
      const proj = buildSubAgentContext({
        childRole: 'subagent',
        task: 'Inspect database',
        targetFiles: ['src/db/index.ts'],
        parentTarget: { mode: 'project', provider: 'openai', modelId: 'gpt-4o' },
        rt: { workspaceDir: wsDir, scanner, skillsManager, mcpRegistry },
        subCkptId: 'ckpt-test',
        provider: 'openai',
        modelId: 'gpt-4o',
        apiKeyId: null,
        workspaceSettings: { disabledSkills: ['workspace:ws-disabled'], disabledRules: ['WORKSPACE:rules/disabled-rule.md'] },
        signal: ac.signal,
      });
      const projSys = proj.messages[0]!.content;
      assert.match(projSys, /Available Skills/);
      assert.match(projSys, /Available MCP Servers/);
      assert.match(projSys, /DB_GLOB_RULE_BODY/);
      assert.match(projSys, /ALWAYS_LOCAL_AGENTS/);
      assert.doesNotMatch(projSys, /ws-disabled/);
      assert.doesNotMatch(projSys, /SHOULD_NOT_APPEAR_RULE/);
      assert.ok(proj.tools.some((t) => t.name === 'mcp__alpha-eager__search_docs'));
      assert.ok(proj.toolCtx.eagerMcpToolMap?.has('mcp__alpha-eager__search_docs'));

      const imp = buildSubAgentContext({
        childRole: 'subagent',
        task: 'Quick check',
        parentTarget: { mode: 'quick_chat', provider: 'openai', modelId: 'gpt-4o' },
        rt: { workspaceDir: wsDir, scanner, skillsManager, mcpRegistry },
        subCkptId: 'ckpt-imp',
        provider: 'openai',
        modelId: 'gpt-4o',
        apiKeyId: null,
        signal: ac.signal,
      });
      const impSys = imp.messages[0]!.content;
      assert.match(impSys, /ALWAYS_GLOBAL_MATRIX/);
      assert.doesNotMatch(impSys, /ALWAYS_LOCAL_AGENTS/);
      assert.doesNotMatch(impSys, /ws-schema/);
      assert.doesNotMatch(impSys, /ws-only-mcp/);
    });
  });

  it('enforces disabled and quick chat workspace filtering in load_skill', async () => {
    await withTempFixture(async ({ wsDir, scanner, skillsManager, mcpRegistry }) => {
      const baseCtx = {
        mode: 'project' as const,
        workspaceDir: wsDir,
        scanner,
        skillsManager,
        mcpRegistry,
        workspaceSettings: { disabledSkills: ['workspace:ws-disabled'] },
      };

      const okGlobal = await executeAgentTool(baseCtx, { id: '1', name: 'load_skill', arguments: { name: 'global-deploy' } });
      assert.match(okGlobal.output, /# Skill: global-deploy/);

      const okWs = await executeAgentTool(baseCtx, { id: '2', name: 'load_skill', arguments: { name: 'ws-schema' } });
      assert.match(okWs.output, /# Skill: ws-schema/);

      await assert.rejects(
        () => executeAgentTool(baseCtx, { id: '3', name: 'load_skill', arguments: { name: 'ws-disabled' } }),
        /disabled in Workspace Settings/i,
      );

      await assert.rejects(
        () => executeAgentTool({ ...baseCtx, mode: 'quick_chat' }, { id: '4', name: 'load_skill', arguments: { name: 'ws-schema' } }),
        /not found/i,
      );

      const impCaps = JSON.parse((await executeAgentTool({ ...baseCtx, mode: 'quick_chat' }, { id: '5', name: 'list_capabilities', arguments: { query: 'ws-schema' } })).output);
      assert.equal(impCaps.skills.some((s: { name: string }) => s.name === 'ws-schema'), false);
      assert.equal(impCaps.mcpServers.some((m: { serverId: string }) => m.serverId === 'ws-only-mcp'), false);
      assert.equal(impCaps.mcpServers.some((m: { serverId: string }) => m.serverId === 'alpha-eager'), true);
    });
  });
});
