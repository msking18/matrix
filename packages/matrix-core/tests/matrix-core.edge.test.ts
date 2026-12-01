/**
 * @fileoverview Edge-case regression tests for `@matrix/matrix-core`.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { NormalizedToolDefinition } from '../../shared-types/src/index.ts';
import {
  UniversalMcpHost,
  evaluateConfidenceGate,
  parseSkillFrontmatter,
} from '../src/index.ts';

test('UniversalMcpHost: schema hash is invariant across reordered nested object keys', () => {
  const host = new UniversalMcpHost();
  const initialTool: NormalizedToolDefinition = {
    name: 'query_db',
    description: 'Run safe parameterized query.',
    parametersSchema: {
      type: 'object',
      required: ['sql'],
      properties: {
        sql: { type: 'string', minLength: 1 },
        params: { type: 'object', additionalProperties: false },
      },
    },
  };
  host.registerServerTools('pg', [initialTool], 'lazy');

  const reorderedTool: NormalizedToolDefinition = {
    name: 'query_db',
    description: 'Run safe parameterized query.',
    parametersSchema: {
      properties: {
        params: { additionalProperties: false, type: 'object' },
        sql: { minLength: 1, type: 'string' },
      },
      required: ['sql'],
      type: 'object',
    },
  };

  const hydrated = host.hydrateTool('pg', 'query_db', reorderedTool);
  assert.equal(hydrated.name, 'query_db');
});

test('parseSkillFrontmatter: handles UTF-8 BOM, trailing delimiter spaces, and |- block scalars', () => {
  const markdown = [
    '\uFEFF---   ',
    'name: bom-skill',
    'description: |-',
    '  Line one summary',
    '  Line two summary',
    '---  ',
    '# Body',
  ].join('\n');

  const entry = parseSkillFrontmatter(markdown, 'D:/skills/bom-skill/SKILL.md');
  assert.equal(entry.name, 'bom-skill');
  assert.equal(entry.description, 'Line one summary Line two summary');
});

test('evaluateConfidenceGate: blocks non-finite confidencePct values on Turn 1', () => {
  const nanResult = evaluateConfidenceGate({
    turnIndex: 1,
    confidencePct: Number.NaN,
    hasMultipleValidApproaches: false,
  });
  assert.equal(nanResult.allowed, false);
  assert.match(nanResult.clarificationPrompt ?? '', /CLARIFICATION REQUIRED/);
});
