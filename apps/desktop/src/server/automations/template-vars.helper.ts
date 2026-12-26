/**
 * @fileoverview Context variable interpolation (`{{input}}`, `{{steps.<id>.output}}`, etc.)
 * and step guard evaluation (`always`, `on_fail`, `on_non_empty`).
 */
import type { StepGuard } from '../../../../../packages/shared-types/src/index.ts';

export interface WorkflowTemplateContext {
  input?: string;
  branch?: string;
  gitDiff?: string;
  selectedFiles?: string[];
  stepOutputs: Record<string, string>;
}

/** Evaluates whether a step should execute given its `when` guard and prior step state. */
export function shouldRunStep(guard: StepGuard | undefined, prevFailed: boolean, prevOutput: string): boolean {
  const g = guard ?? 'always';
  if (g === 'on_success') return !prevFailed;
  if (g === 'on_fail') return prevFailed;
  if (g === 'on_non_empty') return !prevFailed && prevOutput.trim().length > 0;
  return true;
}

/** Replaces `{{...}}` placeholders in `template` using `ctx`. */
export function interpolateTemplateVars(template: string, ctx: WorkflowTemplateContext): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    if (key === 'input') return ctx.input ?? '';
    if (key === 'branch') return ctx.branch ?? '';
    if (key === 'git_diff') return ctx.gitDiff ?? '';
    if (key === 'selected_files') return (ctx.selectedFiles ?? []).join('\n');
    const stepMatch = key.match(/^steps\.([^.]+)\.output$/);
    if (stepMatch) return ctx.stepOutputs[stepMatch[1]] ?? '';
    return '';
  });
}

/** Recursively interpolates string values inside an object/array `args` structure. */
export function interpolateArgs(value: unknown, ctx: WorkflowTemplateContext): unknown {
  if (typeof value === 'string') return interpolateTemplateVars(value, ctx);
  if (Array.isArray(value)) return value.map((v) => interpolateArgs(v, ctx));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateArgs(v, ctx);
    return out;
  }
  return value;
}
