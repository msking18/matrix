/** @fileoverview Unit tests for read_parent_context water-filling/pagination and aborted-turn resume eligibility. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runReadParentContext } from '../src/server/turns/tools/agent-tools-handoff.helper.ts';
import { selectEligibleHistory } from '../src/server/turns/context/prompt-budget.ts';

describe('read_parent_context water-filling and pagination', () => {
  const longPlan = 'PLAN_SECTION '.repeat(1200); // ~15,600 chars
  const dagRepo = {
    getWorkspaceGraph: () => ({
      nodes: [
        { id: 'p1', parentNodeId: null, cognitiveHandoffMd: '' },
        { id: 'c1', parentNodeId: 'p1', cognitiveHandoffMd: '' },
      ],
      edges: [{ sourceNodeId: 'p1', targetNodeId: 'c1' }],
    }),
  };
  const turnsRepo = {
    listNodeTranscript: () => [
      { id: 't1', turnIndex: 0, role: 'user', content: 'Short prompt', status: 'COMPLETED' },
      { id: 't2', turnIndex: 1, role: 'assistant', content: longPlan, status: 'COMPLETED' },
    ],
  };

  it('redistributes unused budget from short turns to long turns without truncating 15.6k plan', () => {
    const out = runReadParentContext({ dagRepo, turnsRepo, projectId: 'proj-1', currentNodeId: 'c1', sourceNodeId: 'p1' });
    assert.ok(out.includes('Short prompt'));
    assert.ok(out.length > 15000);
    assert.ok(!out.includes('[truncated at'));
  });

  it('supports turnIndex and charOffset pagination', () => {
    const page1 = runReadParentContext({ dagRepo, turnsRepo, projectId: 'proj-1', currentNodeId: 'c1', sourceNodeId: 'p1', turnIndex: 2, charOffset: 100 });
    assert.ok(page1.includes('chars 100..'));
  });
});

describe('selectEligibleHistory abort/failure exclusion', () => {
  it('retains non-empty ABORTED assistant turns with interruption marker and excludes FAILED/empty ABORTED turns', () => {
    const res = selectEligibleHistory([
      { id: 'u1', turnIndex: 0, role: 'user', status: 'COMPLETED', content: 'Build app', provider: 'gemini', modelId: 'gemini-4', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0, createdAt: '' },
      { id: 'a1', turnIndex: 1, role: 'assistant', status: 'ABORTED', content: 'partial aborted', provider: 'gemini', modelId: 'gemini-4', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0, createdAt: '' },
      { id: 'a2', turnIndex: 2, role: 'assistant', status: 'FAILED', content: 'error', provider: 'gemini', modelId: 'gemini-4', attachments: [], skills: [], mcpTools: [], costUsd: 0, totalTokens: 0, createdAt: '' },
    ]);
    assert.equal(res.length, 2);
    assert.equal(res[0].content, 'Build app');
    assert.match(res[1].content, /partial aborted[\s\S]*Interrupted by user before completion/);
  });
});
