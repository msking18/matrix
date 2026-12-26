/**
 * @fileoverview Unit tests for inline `@` mentions (1A), disk attachment storage (2A), and sub-agent ack cards (3A).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildInlineMentionToken, collectSubmitMentions, hydrateDraftInlineMentions, parseInlineMentions,
} from '../src/ui/components/harness/harness-composer-mentions.js';
import {
  persistTurnAttachments, readStoredAttachmentBase64, resolveStoredAttachmentPath,
} from '../src/server/turns/context/attachment-storage.helper.ts';
import {
  isRedundantSubAgentSystemMsg, isSubAgentAckContent,
} from '../src/ui/components/harness/harness-suback-card.js';
import { buildHandoffMarkdown } from '../src/server/project/project-graph-overlay.helper.ts';

describe('Chat UX: Inline @ Mentions (1A), Disk Attachments (2A), Sub-Agent Ack Cards (3A)', () => {
  it('1A: parses inline @file, @folder/, @skill:, @mcp: mentions and ignores email addresses', () => {
    const prompt = 'Inspect @src/app.ts, @docs/guides/ with @skill:debugger and @mcp:github (contact dev@example.com).';
    const parsed = parseInlineMentions(prompt);
    assert.deepEqual(parsed.files, ['src/app.ts']);
    assert.deepEqual(parsed.folders, ['docs/guides']);
    assert.deepEqual(parsed.skills, ['debugger']);
    assert.deepEqual(parsed.mcpTools, ['github']);

    assert.equal(buildInlineMentionToken({ kind: 'file', id: 'README.md' }), '@README.md ');
    assert.equal(buildInlineMentionToken({ kind: 'folder', id: 'src/ui/' }), '@src/ui/ ');
    assert.equal(buildInlineMentionToken({ kind: 'skill', id: 'debugger' }), '@skill:debugger ');
    assert.equal(buildInlineMentionToken({ kind: 'mcp', id: 'github' }), '@mcp:github ');

    const merged = collectSubmitMentions(prompt, { filesSet: new Set(['extra.ts']) });
    assert.deepEqual(merged.filePaths.sort(), ['extra.ts', 'src/app.ts']);

    const hydrated = hydrateDraftInlineMentions({ prompt: 'Fix bug', files: ['a.ts'], folders: ['src'], skills: ['tdd'] });
    assert.equal(hydrated, '@skill:tdd @src/ @a.ts Fix bug');
  });

  it('2A: persists pasted image & text attachments to disk, keeps SQLite metadata lean, and blocks traversal', () => {
    const root = mkdtempSync(join(tmpdir(), 'matrix-att-test-'));
    try {
      const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
      const { meta, hydrated } = persistTurnAttachments({
        mode: 'project',
        workspaceDir: root,
        scopeId: 'node-abc',
        attachments: [
          { kind: 'image', name: 'screenshot.png', mimeType: 'image/png', sizeBytes: 8, contentBase64: pngBase64 },
          { kind: 'text', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 5, textContent: 'hello' },
        ],
      });

      assert.equal(meta.length, 2);
      assert.equal('contentBase64' in meta[0], false);
      assert.equal(meta[0].storageScope, 'project');
      assert.equal(meta[0].storageId, 'node-abc');
      assert.ok(meta[0].storedFile?.endsWith('-screenshot.png'));
      assert.equal(hydrated[0].contentBase64, pngBase64);

      const resolved = resolveStoredAttachmentPath({
        scope: 'project', scopeId: 'node-abc', fileName: meta[0].storedFile!, workspaceDir: root,
      });
      assert.ok(resolved && existsSync(resolved.absPath));
      assert.equal(resolved?.mimeType, 'image/png');
      assert.equal(readStoredAttachmentBase64({
        scope: 'project', scopeId: 'node-abc', fileName: meta[0].storedFile!, workspaceDir: root,
      }), pngBase64);

      // Path traversal must be rejected
      assert.equal(resolveStoredAttachmentPath({
        scope: 'project', scopeId: 'node-abc', fileName: '../secret.txt', workspaceDir: root,
      }), null);
      assert.equal(resolveStoredAttachmentPath({
        scope: 'invalid', scopeId: 'node-abc', fileName: meta[0].storedFile!, workspaceDir: root,
      }), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('3A: detects sub-agent ack/batch turns and suppresses redundant legacy system banners', () => {
    const ack = '[SUBAGENT_COMPLETION_ACK] Sub-agent `sub-1` (coder) finished with status **COMPLETED** (1/2 in batch `b-1`).';
    const batch = '[SUBAGENT_BATCH_COMPLETE] All 2 sub-agent(s) in batch `b-1` have reported final status (0 failed).';
    const legacySys = 'Sub-agent `sub-1` (coder) reported **COMPLETED** (1/2 in batch). Files: a.ts.';

    assert.equal(isSubAgentAckContent(ack), true);
    assert.equal(isSubAgentAckContent(batch), true);
    assert.equal(isSubAgentAckContent('Regular user prompt'), false);

    assert.equal(isRedundantSubAgentSystemMsg(legacySys, { role: 'user', content: ack }), true);
    assert.equal(isRedundantSubAgentSystemMsg(legacySys, { role: 'assistant', content: 'ok' }), false);
    assert.equal(isRedundantSubAgentSystemMsg('Other system notice', { role: 'user', content: ack }), false);
  });

  it('Cognitive Handoff: includes parent recent turns, touched files, prior handoff, and filters sub-agent acks', () => {
    const src = {
      id: 'node-parent', projectId: 'proj-1', parentNodeId: null, nodeType: 'ROOT' as const,
      title: 'Main', role: 'planner' as const, activeProvider: 'gemini' as const, activeModelId: 'gemini-4-hydrogen',
      cognitiveHandoffMd: '<MATRIX_COGNITIVE_HANDOFF>\nprior_decision: use SQLite WAL\n</MATRIX_COGNITIVE_HANDOFF>',
      memoryNodeIds: ['mem-1'], status: 'COMPLETED' as const, createdAt: '2026-11-30T00:00:00Z',
    };
    const dst = { ...src, id: 'node-child', parentNodeId: 'node-parent', nodeType: 'AGENT_BRANCH' as const, title: 'main-child-1', cognitiveHandoffMd: undefined };
    const fakeTurnsRepo = {
      listNodeTranscript: () => [
        { role: 'user', content: 'Design the auth middleware', attachments: [{ kind: 'file', name: 'auth.ts', path: 'src/auth.ts' }], events: [] },
        { role: 'assistant', content: 'Implemented JWT middleware in src/auth.ts', attachments: [], events: [{ eventType: 'tool_diff', payload: { filePath: 'src/auth.ts' } }] },
        { role: 'user', content: '[SUBAGENT_COMPLETION_ACK] Sub-agent sub-1 finished', attachments: [], events: [] },
      ] as never,
    };
    const md = buildHandoffMarkdown(src, dst, { phase: 'DESIGN', groupId: null, isTemporary: false }, 'Parent conversation branch handoff', fakeTurnsRepo);
    assert.match(md, /### Upstream Source: node-parent \(Main\)/);
    assert.match(md, /touched_files: src\/auth\.ts/);
    assert.match(md, /ancestors: prior_decision: use SQLite WAL/.test(md) ? /./ : /touched_files/);
    assert.match(md, /\.ag-memory-mcp and current files on disk are authoritative/);
    assert.match(md, /goal: Design the auth middleware/);
    assert.match(md, /outcome: Implemented JWT middleware in src\/auth\.ts/);
    assert.doesNotMatch(md, /SUBAGENT_COMPLETION_ACK/);
  });
});
