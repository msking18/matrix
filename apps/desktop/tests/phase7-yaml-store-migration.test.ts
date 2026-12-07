/**
 * @fileoverview Tests for Phase 7 Task 1: YAML round-trip, legacy automations.json migration, and starter templates.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { STARTER_WORKFLOW_TEMPLATES } from '../src/server/automations/starter-templates.helper.ts';
import { WorkflowsYamlStore } from '../src/server/automations/workflows-yaml-store.ts';
import { parseWorkflowYaml, serializeWorkflowYaml } from '../src/server/automations/yaml-lite.helper.ts';

test('YAML serializer round-trips multi-step workflows and migrates legacy automations.json to .bak', () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p7-yaml-'));
  const wsDir = join(dir, 'ws');
  const globalRoot = join(dir, 'global');
  mkdirSync(join(wsDir, '.matrix'), { recursive: true });

  const tpl = STARTER_WORKFLOW_TEMPLATES[0];
  const parsed = parseWorkflowYaml(serializeWorkflowYaml(tpl));
  assert.equal(parsed.id, tpl.id);
  assert.equal(parsed.steps.length, tpl.steps.length);
  assert.equal(parsed.steps[0].command, tpl.steps[0].command);

  // Legacy automations.json migration
  writeFileSync(
    join(wsDir, '.matrix', 'automations.json'),
    JSON.stringify([{ id: 'auto-1', title: 'Legacy Status', kind: 'MACRO', commandOrPrompt: 'git status' }]),
    'utf8',
  );

  const store = new WorkflowsYamlStore({ globalRoot, workspaceDir: wsDir });
  try {
    const list = store.listWorkflows(false);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'auto-1');
    assert.equal(list[0].kind, 'macro');
    assert.equal(existsSync(join(wsDir, '.matrix', 'automations.json')), false);
    assert.equal(existsSync(join(wsDir, '.matrix', 'automations.json.bak')), true);

    assert.equal(store.deleteWorkflow('auto-1'), true);
    assert.equal(store.listWorkflows(false).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
