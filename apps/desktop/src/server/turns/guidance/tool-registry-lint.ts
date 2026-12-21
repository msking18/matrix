/**
 * @fileoverview Static linter for tool definitions checking duplicates, description quality,
 * and schema completeness.
 */
import type { NormalizedToolDefinition } from '../../../../../../packages/shared-types/src/index.ts';

export interface ToolLintIssue {
  toolName: string;
  issue: string;
}

/** Validates tool definitions for duplicate names, weak descriptions, and missing schemas. */
export function lintToolDefinitions(tools: readonly NormalizedToolDefinition[]): ToolLintIssue[] {
  const issues: ToolLintIssue[] = [];
  const seen = new Set<string>();
  for (const t of tools) {
    if (!t.name?.trim()) {
      issues.push({ toolName: '(unnamed)', issue: 'Tool is missing a name.' });
      continue;
    }
    if (seen.has(t.name)) issues.push({ toolName: t.name, issue: 'Duplicate tool name.' });
    seen.add(t.name);
    if (!t.description || t.description.trim().length < 15) {
      issues.push({ toolName: t.name, issue: 'Description is missing or too short (< 15 chars).' });
    }
    const schema = (t.parametersSchema ?? (t as { parameters?: Record<string, unknown> }).parameters) as Record<string, unknown> | undefined;
    if (!schema || schema.type !== 'object' || typeof schema.properties !== 'object' || !schema.properties) {
      issues.push({ toolName: t.name, issue: 'Missing object parametersSchema with properties.' });
    }
  }
  return issues;
}
