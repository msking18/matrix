import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMultiEdit } from '../src/server/turns/tools/tool-snapshot.helper.ts';

describe('Tool Hardening: runMultiEdit', () => {
  it('auto-parses valid stringified JSON edits array and gives a clear error on malformed JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mx-multiedit-'));
    try {
      const fp = join(dir, 'sample.py');
      writeFileSync(fp, 'a = 1\nb = 2\n', 'utf8');

      const res = runMultiEdit({
        mode: 'project',
        wsDir: dir,
        checkpointId: 'ckpt-1',
        args: {
          filePath: 'sample.py',
          edits: JSON.stringify([
            { oldText: 'a = 1', newText: 'a = 10' },
            { oldText: 'b = 2', newText: 'b = 20' },
          ]),
        },
      });
      assert.match(res.output, /Applied 2 edits/);
      assert.equal(readFileSync(fp, 'utf8'), 'a = 10\nb = 20\n');

      assert.throws(
        () => runMultiEdit({
          mode: 'project',
          wsDir: dir,
          checkpointId: 'ckpt-1',
          args: { filePath: 'sample.py', edits: '[{"oldText"> bad json' },
        }),
        /malformed stringified JSON/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
