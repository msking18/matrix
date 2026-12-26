/**
 * @fileoverview Unit tests for conversation-scoped Inspector Files extraction and priority merging.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFileToolAction, extractFileArgPath, extractTranscriptFiles, mergeConversationFile,
} from '../src/ui/components/inspector/harness-inspector-files.js';

describe('Inspector Files conversation scoping', () => {
  it('classifies file tools and extracts file paths only for individual file tools', () => {
    assert.equal(classifyFileToolAction('write_file'), 'CREATED');
    assert.equal(classifyFileToolAction('edit_file'), 'EDITED');
    assert.equal(classifyFileToolAction('read_file'), 'READ');
    assert.equal(classifyFileToolAction('delete_file'), 'DELETED');

    assert.equal(extractFileArgPath('read_file', { filePath: 'src/app.ts' }), 'src/app.ts');
    assert.equal(extractFileArgPath('edit_file', JSON.stringify({ file_path: 'src/index.ts' })), 'src/index.ts');
    assert.equal(extractFileArgPath('list_files', { path: 'src/' }), '');
    assert.equal(extractFileArgPath('run_shell_command', { path: 'src/app.ts' }), '');
  });

  it('extracts user attachments, read/edited/created tool touches, and upgrades priority cleanly', () => {
    const transcript = [
      {
        role: 'user',
        files: ['README.md'],
        attachments: [
          { kind: 'file', path: 'docs/spec.md' },
          { kind: 'folder', path: 'src/' },
        ],
      },
      {
        role: 'assistant',
        events: [
          { eventType: 'tool_start', toolName: 'read_file', payload: { callId: 'c1', arguments: { filePath: 'src/main.ts' } } },
          { eventType: 'tool_result', toolName: 'read_file', payload: { callId: 'c1', ok: true } },
          { eventType: 'tool_diff', toolName: 'edit_file', payload: { filePath: 'src/main.ts', diffText: '--- a\n+++ b' } },
          { eventType: 'tool_result', toolName: 'write_file', payload: { callId: 'c2', ok: true, editedFile: 'src/new.ts' } },
          { eventType: 'tool_start', toolName: 'read_file', payload: { callId: 'c3', args: { path: 'src/new.ts' } } },
          { eventType: 'tool_result', toolName: 'read_file', payload: { callId: 'c3', ok: true } },
          { eventType: 'tool_start', toolName: 'read_file', payload: { callId: 'c4', args: { path: 'does_not_exist.tmp' } } },
          { eventType: 'tool_result', toolName: 'read_file', payload: { callId: 'c4', ok: false, error: 'Path not found' } },
          { eventType: 'tool_start', toolName: 'read_file', payload: { callId: 'c5', args: { path: '../package.json' } } },
          { eventType: 'tool_result', toolName: 'read_file', payload: { callId: 'c5', ok: false, error: 'Escapes workspace' } },
        ],
      },
    ];

    const files = extractTranscriptFiles(transcript);
    assert.deepEqual([...files.keys()].sort(), ['README.md', 'docs/spec.md', 'src/main.ts', 'src/new.ts']);
    assert.equal(files.get('README.md')?.action, 'ATTACHED');
    assert.equal(files.get('docs/spec.md')?.action, 'ATTACHED');
    assert.equal(files.get('src/main.ts')?.action, 'EDITED');
    assert.equal(files.get('src/main.ts')?.diffText, '--- a\n+++ b');
    // CREATED must not be downgraded to READ by a subsequent read_file
    assert.equal(files.get('src/new.ts')?.action, 'CREATED');
  });

  it('preserves diffText when merging subsequent non-diff events', () => {
    const map = new Map();
    mergeConversationFile(map, 'a.ts', { toolName: 'edit_file', diffText: '@@ -1 +1 @@' });
    mergeConversationFile(map, 'a.ts', { toolName: 'read_file' });
    assert.equal(map.get('a.ts')?.action, 'EDITED');
    assert.equal(map.get('a.ts')?.diffText, '@@ -1 +1 @@');
  });
});
