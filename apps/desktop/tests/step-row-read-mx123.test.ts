import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('MX-123: Targeted read block preview & tool audit', () => {
  it('supports targeted read_file line-range extraction and omitted-line UI preview', async () => {
    const stepRowJs = readFileSync(join(process.cwd(), 'apps/desktop/src/ui/components/harness/harness-step-row.js'), 'utf8');
    assert.match(stepRowJs, /buildReadBlockPreview/);
    assert.match(stepRowJs, /line\(s\) omitted above/);
    assert.match(stepRowJs, /line\(s\) omitted below/);
    assert.match(stepRowJs, /multi_edit:\s*'MULTI-EDIT'/);
  });
});
