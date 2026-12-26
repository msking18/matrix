/**
 * @fileoverview MX-136 follow-up tests: Matrix-native plugin skill roots,
 * rule frontmatter `skills:` auto-hydration, raised `capSkillBody` limit with
 * `read_file` hint, and `load_skill` exemption from mid-turn observation masking.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CustomizationsScanner } from '../src/server/customizations/customizations-scanner.ts';
import { collectTriggeredRuleSkills, parseRuleFrontmatter } from '../src/server/customizations/rule-frontmatter.helper.ts';
import { SkillsManagerService } from '../src/server/customizations/skills-manager-service.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { buildStepWireMessages } from '../src/server/turns/context/context-compactor.helper.ts';
import { capSkillBody } from '../src/server/turns/tools/tool-output-budget.helper.ts';

function withTempSkillsFixture(fn: (ctx: { homeDir: string; wsDir: string; scanner: CustomizationsScanner; skillsManager: SkillsManagerService }) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'mtx-mx136-cap-'));
  const homeDir = join(root, 'home');
  const wsDir = join(root, 'ws');
  mkdirSync(join(homeDir, '.matrix', 'skills', 'global-deploy'), { recursive: true });
  mkdirSync(join(wsDir, '.matrix', 'rules'), { recursive: true });
  mkdirSync(join(wsDir, '.matrix', 'skills', 'ws-schema'), { recursive: true });
  writeFileSync(join(homeDir, '.matrix', 'skills', 'global-deploy', 'SKILL.md'), '---\nname: global-deploy\ndescription: Deploy services safely.\n---\n# Deploy\nRun verify first.\n', 'utf8');
  writeFileSync(join(wsDir, '.matrix', 'skills', 'ws-schema', 'SKILL.md'), '---\nname: ws-schema\ndescription: Validate SQLite schema.\n---\n# Schema\nCheck foreign keys.\n', 'utf8');
  const scanner = new CustomizationsScanner(wsDir, { homeDir });
  const skillsManager = new SkillsManagerService(wsDir, { homeDir });
  return Promise.resolve(fn({ homeDir, wsDir, scanner, skillsManager })).finally(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe('MX-136: Plugin Roots, Rule skills: Auto-Hydration & Context Preservation', () => {
  it('allows reading plugin skills from global and workspace .matrix/plugins roots', async () => {
    await withTempSkillsFixture(({ homeDir, wsDir, skillsManager }) => {
      const globalPluginSkill = join(homeDir, '.matrix', 'plugins', 'my-global-plugin', 'skills', 'gp-skill', 'SKILL.md');
      const wsPluginSkill = join(wsDir, '.matrix', 'plugins', 'my-ws-plugin', 'skills', 'wp-skill', 'SKILL.md');
      mkdirSync(join(homeDir, '.matrix', 'plugins', 'my-global-plugin', 'skills', 'gp-skill'), { recursive: true });
      mkdirSync(join(wsDir, '.matrix', 'plugins', 'my-ws-plugin', 'skills', 'wp-skill'), { recursive: true });
      writeFileSync(globalPluginSkill, '---\nname: gp-skill\ndescription: Global plugin skill.\n---\n# GP\nFollow global plugin steps.\n', 'utf8');
      writeFileSync(wsPluginSkill, '---\nname: wp-skill\ndescription: Workspace plugin skill.\n---\n# WP\nFollow ws plugin steps.\n', 'utf8');

      const gp = skillsManager.readSkill({ skillPath: globalPluginSkill });
      assert.equal(gp.name, 'gp-skill');
      assert.equal(gp.source, 'plugin');
      assert.equal(gp.editable, false);
      assert.match(gp.body, /Follow global plugin steps/);

      const wp = skillsManager.readSkill({ skillPath: wsPluginSkill });
      assert.equal(wp.name, 'wp-skill');
      assert.equal(wp.source, 'plugin');
      assert.equal(wp.editable, false);
      assert.match(wp.body, /Follow ws plugin steps/);
    });
  });

  it('auto-hydrates skills declared in rule frontmatter when alwaysApply or glob-matched', async () => {
    await withTempSkillsFixture(({ wsDir, scanner, skillsManager }) => {
      writeFileSync(join(wsDir, '.matrix', 'rules', 'always-skill.md'), '---\nskills: [global-deploy]\n---\nAlways check deploy rules.\n', 'utf8');
      writeFileSync(join(wsDir, '.matrix', 'rules', 'db-skill.md'), '---\nglobs: ["src/db/**"]\nskills:\n  - ws-schema\n---\nCheck DB schema first.\n', 'utf8');

      const parsed = parseRuleFrontmatter('---\nglobs: ["src/db/**"]\nskills:\n  - ws-schema\n---\nBody');
      assert.deepEqual(parsed.frontmatter.skills, ['ws-schema']);
      assert.deepEqual(collectTriggeredRuleSkills(scanner.scanRules(), { mode: 'project', activePaths: ['src/ui/app.ts'] }), ['global-deploy']);
      assert.deepEqual(collectTriggeredRuleSkills(scanner.scanRules(), { mode: 'project', activePaths: ['src/db/init.ts'] }), ['global-deploy', 'ws-schema']);

      const noMatchMsgs = buildAgentMessages({ mode: 'project', prompt: 'Edit UI' }, [], { workspaceDir: wsDir, scanner, skillsManager, toolsEnabled: true });
      assert.match(noMatchMsgs[0]!.content, /### @skill global-deploy/);
      assert.doesNotMatch(noMatchMsgs.at(-1)!.content, /### @skill global-deploy/);
      assert.doesNotMatch(noMatchMsgs.at(-1)!.content, /### @skill ws-schema/);

      const matchMsgs = buildAgentMessages({ mode: 'project', prompt: 'Edit DB', filePaths: ['src/db/schema.ts'] }, [], { workspaceDir: wsDir, scanner, skillsManager, toolsEnabled: true });
      assert.equal(noMatchMsgs[0]!.content, matchMsgs[0]!.content, 'system prefix must stay byte-stable across glob matches');
      assert.match(matchMsgs[0]!.content, /### @skill global-deploy/);
      assert.doesNotMatch(matchMsgs.at(-1)!.content, /### @skill global-deploy/);
      assert.match(matchMsgs.at(-1)!.content, /### @skill ws-schema/);
    });
  });

  it('preserves 12k skill intact and includes read_file hint past 24k in capSkillBody', () => {
    const twelveK = 'S'.repeat(12_000);
    assert.equal(capSkillBody(twelveK), twelveK);

    const thirtyK = 'X'.repeat(30_000);
    const capped = capSkillBody(thirtyK, undefined, '/skills/big/SKILL.md');
    assert.ok(capped.length < thirtyK.length);
    assert.match(capped, /skill truncated 6000 chars/);
    assert.match(capped, /read_file\("\/skills\/big\/SKILL\.md"\)/);
  });

  it('never masks load_skill tool outputs during mid-turn observation masking', () => {
    const skillBody = 'IMPORTANT_SKILL_RULE\n' + 'k'.repeat(2_000);
    const fileBody = 'FILE_CONTENT\n' + 'f'.repeat(2_000);
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'go' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc1', name: 'load_skill', arguments: { name: 'ws-schema' } }] },
      { role: 'tool' as const, toolCallId: 'tc1', toolName: 'load_skill', content: skillBody },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc2', name: 'read_file', arguments: { filePath: 'a.ts' } }] },
      { role: 'tool' as const, toolCallId: 'tc2', toolName: 'read_file', content: fileBody },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc3', name: 'read_file', arguments: { filePath: 'b.ts' } }] },
      { role: 'tool' as const, toolCallId: 'tc3', toolName: 'read_file', content: 'recent b' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc4', name: 'read_file', arguments: { filePath: 'c.ts' } }] },
      { role: 'tool' as const, toolCallId: 'tc4', toolName: 'read_file', content: 'recent c' },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'tc5', name: 'read_file', arguments: { filePath: 'd.ts' } }] },
      { role: 'tool' as const, toolCallId: 'tc5', toolName: 'read_file', content: 'recent d' },
    ];
    const wire = buildStepWireMessages(messages, { keepRecentToolSteps: 2, minMaskChars: 100, maskThresholdChars: 100 });
    const skillTool = wire.find((m) => m.toolCallId === 'tc1')!;
    const oldFileTool = wire.find((m) => m.toolCallId === 'tc2')!;
    assert.equal(skillTool.content, skillBody);
    assert.match(oldFileTool.content, /\[read_file a\.ts — .* re-run tool if exact lines are needed\]/);
  });
});
