/**
 * @fileoverview Zero-dependency readable YAML serializer and parser for Matrix
 * `WorkflowDefinition` files (`~/.matrix/{macros,automations}/*.yaml`).
 */
import type { AutomationStepDef, WorkflowDefinition } from '../../../../../packages/shared-types/src/index.ts';

function formatScalar(v: unknown): string {
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v ?? '');
  if (/^[a-zA-Z0-9._:/-]+$/.test(s) && s !== 'true' && s !== 'false' && s !== 'null') return s;
  return JSON.stringify(s);
}

function parseScalar(raw: string): unknown {
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    if (t.startsWith('"')) {
      try { return JSON.parse(t); } catch { /* fallback */ }
    }
    return t.slice(1, -1);
  }
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try { return JSON.parse(t); } catch { /* fallback */ }
  }
  return t;
}

/** Serializes a {@link WorkflowDefinition} into readable YAML. */
export function serializeWorkflowYaml(wf: WorkflowDefinition): string {
  const lines: string[] = [
    `id: ${formatScalar(wf.id)}`,
    `name: ${formatScalar(wf.name)}`,
    `kind: ${formatScalar(wf.kind)}`,
    `scope: ${formatScalar(wf.scope)}`,
    `description: ${formatScalar(wf.description)}`,
    `isolation: ${formatScalar(wf.isolation)}`,
    `maxBudgetUsd: ${wf.maxBudgetUsd}`,
    `maxSteps: ${wf.maxSteps}`,
  ];
  if (wf.inputPrompt) lines.push(`inputPrompt: ${formatScalar(wf.inputPrompt)}`);
  if (wf.pinned) lines.push('pinned: true');
  lines.push(`createdAt: ${formatScalar(wf.createdAt)}`);
  lines.push(`updatedAt: ${formatScalar(wf.updatedAt)}`);
  lines.push('steps:');
  for (const s of wf.steps) {
    lines.push(`  - id: ${formatScalar(s.id)}`);
    lines.push(`    kind: ${formatScalar(s.kind)}`);
    if (s.when) lines.push(`    when: ${formatScalar(s.when)}`);
    if (s.command !== undefined) lines.push(`    command: ${formatScalar(s.command)}`);
    if (s.background) lines.push('    background: true');
    if (s.serverId) lines.push(`    serverId: ${formatScalar(s.serverId)}`);
    if (s.toolName) lines.push(`    toolName: ${formatScalar(s.toolName)}`);
    if (s.args) lines.push(`    args: ${JSON.stringify(s.args)}`);
    if (s.prompt !== undefined) lines.push(`    prompt: ${formatScalar(s.prompt)}`);
    if (s.role) lines.push(`    role: ${formatScalar(s.role)}`);
    if (s.provider) lines.push(`    provider: ${formatScalar(s.provider)}`);
    if (s.modelId) lines.push(`    modelId: ${formatScalar(s.modelId)}`);
    if (s.thinkingLevel) lines.push(`    thinkingLevel: ${formatScalar(s.thinkingLevel)}`);
    if (s.createReviewTasks) lines.push('    createReviewTasks: true');
  }
  return `${lines.join('\n')}\n`;
}

/** Parses a readable YAML workflow string back into a {@link WorkflowDefinition}. */
export function parseWorkflowYaml(yamlText: string): WorkflowDefinition {
  const top: Record<string, unknown> = {};
  const steps: AutomationStepDef[] = [];
  let inSteps = false;
  let currentStep: Record<string, unknown> | null = null;

  for (const rawLine of yamlText.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;
    if (/^steps:\s*$/.test(rawLine)) { inSteps = true; continue; }

    if (inSteps && /^\s*-\s+/.test(rawLine)) {
      if (currentStep) steps.push(currentStep as unknown as AutomationStepDef);
      currentStep = {};
      const rest = rawLine.replace(/^\s*-\s+/, '');
      const idx = rest.indexOf(':');
      if (idx > 0) currentStep[rest.slice(0, idx).trim()] = parseScalar(rest.slice(idx + 1));
      continue;
    }

    const idx = rawLine.indexOf(':');
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const val = parseScalar(rawLine.slice(idx + 1));
    if (inSteps && currentStep && /^\s{2,}/.test(rawLine)) {
      currentStep[key] = val;
    } else {
      inSteps = false;
      top[key] = val;
    }
  }
  if (currentStep) steps.push(currentStep as unknown as AutomationStepDef);

  return {
    id: String(top.id ?? ''),
    name: String(top.name ?? top.id ?? 'Untitled'),
    kind: top.kind === 'macro' ? 'macro' : 'automation',
    scope: top.scope === 'global' ? 'global' : 'workspace',
    description: String(top.description ?? ''),
    isolation: top.isolation === 'worktree' || top.isolation === 'shared' ? top.isolation : 'read-only',
    maxBudgetUsd: typeof top.maxBudgetUsd === 'number' ? top.maxBudgetUsd : 1.0,
    maxSteps: typeof top.maxSteps === 'number' ? top.maxSteps : 10,
    ...(typeof top.inputPrompt === 'string' ? { inputPrompt: top.inputPrompt } : {}),
    ...(top.pinned === true ? { pinned: true } : {}),
    steps,
    createdAt: String(top.createdAt ?? new Date().toISOString()),
    updatedAt: String(top.updatedAt ?? new Date().toISOString()),
  };
}
