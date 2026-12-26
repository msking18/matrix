/**
 * @fileoverview Regression tests for MCP screenshot base64 validation and DLP/truncation safety.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DlpSecretFirewall } from '../../../packages/security-vault/src/index.ts';
import { extractMcpImageAttachments, normalizeValidBase64 } from '../src/server/turns/tools/agent-tools-image.helper.ts';
import { runCallMcpToolWithImages, type McpToolRegistryLike } from '../src/server/turns/tools/agent-tools-mcp.helper.ts';

describe('MCP image extraction & DLP regression', () => {
  it('prefers intact imageDataUrl over omitted/redacted content[] blocks', () => {
    const atts = extractMcpImageAttachments({
      ok: true,
      content: [
        { type: 'text', text: 'Took a screenshot' },
        { type: 'image', mimeType: 'image/jpeg', omitted: true, data: '[REDACTED_MATRIX_SECRET]' },
      ],
      imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    });
    assert.equal(atts.length, 1);
    assert.equal(atts[0]?.mimeType, 'image/jpeg');
    assert.equal(atts[0]?.contentBase64, '/9j/4AAQSkZJRg==');
  });

  it('rejects redacted placeholders and malformed base64 payloads', () => {
    const atts = extractMcpImageAttachments({
      content: [
        { type: 'image', mimeType: 'image/jpeg', data: '[REDACTED_MATRIX_SECRET]' },
        { type: 'image', mimeType: 'image/png', data: 'abcde' },
        { type: 'image', mimeType: 'image/png', data: 'not valid base64!!!' },
      ],
    });
    assert.deepEqual(atts, []);
    assert.equal(normalizeValidBase64('[REDACTED_MATRIX_SECRET]'), null);
    assert.equal(normalizeValidBase64('abcde'), null);
  });

  it('normalizes whitespace, base64url, and data-URL-prefixed image blocks', () => {
    const atts = extractMcpImageAttachments({
      content: [
        { type: 'image', mimeType: 'image/png', data: 'data:image/png;base64,iVBORw0K\nGgo-' },
      ],
    });
    assert.equal(atts.length, 1);
    assert.equal(atts[0]?.contentBase64, 'iVBORw0KGgo+');
  });

  it('strips imageDataUrl/imageDataUrls from text output while attaching intact image in runCallMcpToolWithImages', async () => {
    const jpegB64 = '/9j/4AAQSkZJRg==';
    const reg: McpToolRegistryLike = {
      listCatalog: () => [{
        serverId: 'chrome-devtools-mcp',
        name: 'Chrome DevTools',
        enabled: true,
        scope: 'global',
        pinnedTools: [{ name: 'take_screenshot', description: 'Screenshot', enabled: true }],
      }],
      callTool: async () => ({
        ok: true,
        isError: false,
        content: [
          { type: 'text', text: 'Took a screenshot' },
          { type: 'image', mimeType: 'image/jpeg', omitted: true, note: 'Image omitted' },
        ],
        text: 'Took a screenshot',
        imageDataUrl: `data:image/jpeg;base64,${jpegB64}`,
        imageDataUrls: [`data:image/jpeg;base64,${jpegB64}`],
      }),
    };

    const res = await runCallMcpToolWithImages({
      mcpRegistry: reg,
      args: { serverId: 'chrome-devtools-mcp', toolName: 'take_screenshot', arguments: {} },
      dlp: new DlpSecretFirewall(),
    });
    assert.equal(res.imageAttachments?.length, 1);
    assert.equal(res.imageAttachments?.[0]?.contentBase64, jpegB64);
    assert.equal(res.output.includes('imageDataUrl'), false);
    assert.equal(res.output.includes('imageDataUrls'), false);
    assert.equal(res.output.includes('[REDACTED_MATRIX_SECRET]'), false);
  });
});
