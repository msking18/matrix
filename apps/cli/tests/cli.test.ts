/**
 * @fileoverview Unit tests for the headless Matrix CLI (`matrix blame`, `matrix stats`,
 * help output, and argument/subcommand error exit codes).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProvenanceSpanRecord, UsageLedgerRecord } from '../../../packages/shared-types/src/index.ts';
import { executeMatrixCli } from '../src/index.ts';
import type { CliExecutionContext } from '../src/index.ts';

const SAMPLE_AUTH_SOURCE = [
  'export class AuthService {',
  '  validateToken(token: string): boolean {',
  '    return token.startsWith("mtx_");',
  '  }',
  '  // manual comment',
  '}',
].join('\n');

const makeSpan = (overrides: Partial<ProvenanceSpanRecord>): ProvenanceSpanRecord => ({
  id: 'span-1', projectId: 'proj-matrix', conversationNodeId: 'dag-node-42',
  turnId: 'turn-1', filePath: 'src/auth.ts', startLine: 1, endLine: 4, astSymbolPath: 'AuthService.validateToken',
  lineContentHashes: ['h1'], authorType: 'LLM', provider: 'gemini', requestedModelId: 'gemini-2.5-pro',
  modelId: 'gemini-2.5-pro', upstreamProvider: null, apiKeyId: 'key-1', memoryNodeIds: [], costUsd: 0.042,
  status: 'COMMITTED', vcsRevisionId: 'rev-1', createdAt: '2026-11-18T10:00:00.000Z',
  ...overrides,
});

const SAMPLE_SPANS: ProvenanceSpanRecord[] = [
  makeSpan({ id: 'span-1', memoryNodeIds: ['adr-1'] }),
  makeSpan({
    id: 'span-2', conversationNodeId: 'dag-node-43', turnId: 'turn-2', filePath: 'packages/core/router.ts',
    startLine: 1, endLine: 6, astSymbolPath: 'routeTurn', provider: 'anthropic', requestedModelId: 'claude-3-7-sonnet',
    modelId: 'claude-3-7-sonnet', apiKeyId: 'key-2', costUsd: 0.12, status: 'DIRTY', vcsRevisionId: null,
    createdAt: '2026-11-18T10:05:00.000Z',
  }),
  makeSpan({
    id: 'span-3', conversationNodeId: 'dag-node-44', turnId: 'turn-3', startLine: 10, endLine: 11,
    astSymbolPath: 'AuthService.oldHelper', costUsd: 0.01, status: 'REVERTED', vcsRevisionId: null,
    createdAt: '2026-11-18T09:50:00.000Z',
  }),
];

const makeUsage = (overrides: Partial<UsageLedgerRecord>): UsageLedgerRecord => ({
  id: 'use-1', timestamp: '2026-11-18T10:00:00.000Z', dateDay: '2026-11-18', dateMonth: '2026-11',
  projectId: 'proj-matrix', conversationNodeId: 'dag-node-42', apiKeyId: 'key-1',
  provider: 'gemini', requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', upstreamProvider: null,
  providerGenerationId: null, wasModelSwapped: false, role: 'coder', inputTokens: 1000, outputTokens: 500,
  cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 1500, costUsd: 0.08,
  latencyMs: 900, wasDeadEnd: false,
  ...overrides,
});

const SAMPLE_USAGE: UsageLedgerRecord[] = [
  makeUsage({ id: 'use-1' }),
  makeUsage({
    id: 'use-2', timestamp: '2026-11-18T09:50:00.000Z', conversationNodeId: 'dag-node-44',
    inputTokens: 400, outputTokens: 100, totalTokens: 500, costUsd: 0.02, latencyMs: 500, wasDeadEnd: true,
  }),
];

function createContext(overrides?: Partial<CliExecutionContext>): CliExecutionContext {
  return {
    projectId: 'proj-matrix',
    async readFile(filePath: string): Promise<string> {
      if (filePath === 'src/auth.ts') return SAMPLE_AUTH_SOURCE;
      throw new Error(`ENOENT: ${filePath}`);
    },
    async loadSpans(): Promise<ProvenanceSpanRecord[]> {
      return SAMPLE_SPANS;
    },
    async loadUsage(): Promise<UsageLedgerRecord[]> {
      return SAMPLE_USAGE;
    },
    ...overrides,
  };
}

describe('Matrix Headless CLI', () => {
  it('renders help for --help, -h, and empty args', async () => {
    const ctx = createContext();
    for (const args of [['--help'], ['-h'], []]) {
      const res = await executeMatrixCli(args, ctx);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stderr, '');
      assert.match(res.stdout, /matrix blame <filePath>/);
      assert.match(res.stdout, /matrix stats/);
    }
  });

  it('runs matrix blame src/auth.ts with line attribution, cost, DAG node, and AST symbol', async () => {
    const res = await executeMatrixCli(['blame', 'src/auth.ts'], createContext());
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /File: src\/auth\.ts \(6 lines\)/);
    assert.match(res.stdout, /1\s+\|\s+gemini-2\.5-pro\s+\|\s+\$0\.0420\s+\|\s+dag-node-42\s+\|\s+AuthService\.validateToken\s+\|\s+export class AuthService \{/);
    assert.match(res.stdout, /5\s+\|\s+HUMAN\s+\|\s+\$0\.0000\s+\|\s+-\s+\|\s+-\s+\|\s+\/\/ manual comment/);
  });

  it('runs matrix stats with model composition %, directory breakdown, and Code Survival ROI', async () => {
    const res = await executeMatrixCli(['stats'], createContext());
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /Total Tracked Lines: 10/);
    assert.match(res.stdout, /Model Composition Breakdown:/);
    assert.match(res.stdout, /claude-3-7-sonnet.*60\.00%/);
    assert.match(res.stdout, /gemini-2\.5-pro.*40\.00%/);
    assert.match(res.stdout, /Directory Ownership:/);
    assert.match(res.stdout, /packages\/core.*claude-3-7-sonnet/);
    assert.match(res.stdout, /src\s+\|\s+4\s+\|\s+gemini-2\.5-pro/);
    assert.match(res.stdout, /Code Survival ROI:/);
    assert.match(res.stdout, /Model\s+\|\s+Spend\s+\|\s+Surviving Lines\s+\|\s+Survival %\s+\|\s+\$\/Line\s+\|\s+Dead-End Waste %/);
    assert.match(res.stdout, /gemini-2\.5-pro\s+\|\s+\$0\.1000\s+\|\s+4\s+\|\s+66\.7%\s+\|\s+\$0\.0250\s+\|\s+20\.0%/);
  });

  it('returns exitCode 1 for missing blame file path or read error and exitCode 2 for unknown subcommand', async () => {
    const ctx = createContext();

    const missingArg = await executeMatrixCli(['blame'], ctx);
    assert.equal(missingArg.exitCode, 1);
    assert.equal(missingArg.stdout, '');
    assert.match(missingArg.stderr, /Missing required <filePath> argument/);

    const readErr = await executeMatrixCli(['blame', 'src/missing.ts'], ctx);
    assert.equal(readErr.exitCode, 1);
    assert.match(readErr.stderr, /ENOENT/);

    const unknown = await executeMatrixCli(['deploy'], ctx);
    assert.equal(unknown.exitCode, 2);
    assert.equal(unknown.stdout, '');
    assert.match(unknown.stderr, /Unknown subcommand "deploy"/);

    const badFlag = await executeMatrixCli(['blame', '--badflag'], ctx);
    assert.equal(badFlag.exitCode, 1);
    assert.match(badFlag.stderr, /Unexpected flag "--badflag"/);
  });

  it('strips trailing newline on POSIX-terminated files so no phantom trailing line is emitted', async () => {
    const ctx = createContext({
      async readFile() { return `${SAMPLE_AUTH_SOURCE}\n`; },
    });
    const res = await executeMatrixCli(['blame', 'src/auth.ts'], ctx);
    assert.equal(res.exitCode, 0);
    assert.match(res.stdout, /File: src\/auth\.ts \(6 lines\)/);
  });
});
