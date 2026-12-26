/** @fileoverview Unit tests for headless browser MCP args/frame extraction and Cognitive Handoff parser. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyHeadlessBrowserArgs, extractBrowserImageFrame, isBrowserMcpServer } from '../src/server/customizations/browser-preview.helper.ts';
import { parseCognitiveHandoff } from '../src/ui/components/harness/harness-handoff-card.js';

describe('browser-preview.helper', () => {
  it('detects browser MCP servers and enforces headless args by default', () => {
    assert.equal(isBrowserMcpServer('chrome-devtools-mcp'), true);
    assert.equal(isBrowserMcpServer('github'), false);

    const headlessArgs = applyHeadlessBrowserArgs({ serverId: 'chrome-devtools-mcp', command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] }, true);
    assert.deepEqual(headlessArgs, ['-y', 'chrome-devtools-mcp@latest', '--headless=true']);

    const visibleArgs = applyHeadlessBrowserArgs({ serverId: 'chrome-devtools-mcp', command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest', '--headless=true'] }, false);
    assert.deepEqual(visibleArgs, ['-y', 'chrome-devtools-mcp@latest']);

    const remoteArgs = applyHeadlessBrowserArgs({ serverId: 'chrome-devtools-mcp', command: 'npx', args: ['--browserUrl=http://127.0.0.1:9222'] }, true);
    assert.deepEqual(remoteArgs, ['--browserUrl=http://127.0.0.1:9222']);
  });

  it('extracts base64 image frames from MCP tool content', () => {
    const url = extractBrowserImageFrame([{ type: 'text', text: 'ok' }, { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' }]);
    assert.equal(url, 'data:image/jpeg;base64,QUJD');
    assert.equal(extractBrowserImageFrame([{ type: 'text', text: 'none' }]), null);
  });
});

describe('parseCognitiveHandoff', () => {
  it('parses single-parent handoff fields into structured sections', () => {
    const raw = `<MATRIX_COGNITIVE_HANDOFF>\nsource_node: node-conv-1 (Main)\nsource_phase: DESIGN\nsource_model: gemini/gemini-4-hydrogen\ntarget_node: node-conv-2 (Branch)\nmemory_anchors: none\ntouched_files: a.ts, b.ts\n\nNext micro-task: build UI\n</MATRIX_COGNITIVE_HANDOFF>`;
    const p = parseCognitiveHandoff(raw);
    assert.equal(p.empty, false);
    assert.deepEqual(p.sources, ['node-conv-1 (Main)']);
    assert.equal(p.phase, 'DESIGN');
    assert.equal(p.model, 'gemini/gemini-4-hydrogen');
    assert.equal(p.target, 'node-conv-2 (Branch)');
    assert.deepEqual(p.files, ['a.ts', 'b.ts']);
    assert.deepEqual(p.anchors, []);
    assert.match(p.rest, /Next micro-task: build UI/);
  });
});
