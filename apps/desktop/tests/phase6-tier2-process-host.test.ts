/**
 * @fileoverview Tests for Phase 6 Task 4: Tier 2 isolated child-process PluginProcessHost.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PluginManagerService } from '../src/server/plugins/plugin-manager-service.ts';
import { PluginProcessHost } from '../src/server/plugins/plugin-process-host.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';

test('PluginProcessHost runs Tier 2 plugin in isolated child process with scoped token and auto-disables on crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p6-t2-'));
  const homeDir = join(dir, 'home');
  const srcDir = join(dir, 't2-plugin');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(
    join(srcDir, 'worker.mjs'),
    `let savedCtx = null;
export default {
  activate(ctx) { savedCtx = ctx; },
  tools: {
    echo: (args) => ({ echo: args.msg, hasToken: savedCtx.apiToken.startsWith('mtx_tok_'), perms: savedCtx.permissions }),
    crash: () => { process.exit(42); },
  },
};
`,
    'utf8',
  );
  writeFileSync(
    join(srcDir, 'matrix-plugin.json'),
    JSON.stringify({
      id: 'tier2-echo',
      name: 'Tier 2 Echo',
      version: '1.0.0',
      tier: 2,
      entry: 'worker.mjs',
      permissions: ['tools:register', 'tasks:read'],
      contributes: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }] },
    }),
    'utf8',
  );

  const reg = new GlobalRegistryService({ globalDbPath: join(dir, 'global.db'), masterPassphrase: 'test-passphrase-123' });
  const mgr = new PluginManagerService({ pluginsStore: reg.plugins, homeDir, globalPluginsDir: join(homeDir, '.matrix', 'plugins') });
  const host = new PluginProcessHost({ apiTokensStore: reg.apiTokens, pluginsStore: reg.plugins, defaultTimeoutMs: 4000 });

  try {
    const installed = await mgr.installPlugin({ source: srcDir, scope: 'global', autoApprove: true });
    await host.startPlugin(installed, 'http://127.0.0.1:4173');
    assert.equal(host.isRunning(installed.key), true);

    const res = await host.callPlugin<{ echo: string; hasToken: boolean; perms: string[] }>(installed.key, 'tool.call', {
      toolName: 'echo',
      args: { msg: 'hello-t2' },
    });
    assert.equal(res.echo, 'hello-t2');
    assert.equal(res.hasToken, true);
    assert.deepEqual(res.perms, ['tools:register', 'tasks:read']);

    // Crash auto-disables plugin and revokes token
    await assert.rejects(() => host.callPlugin(installed.key, 'tool.call', { toolName: 'crash', args: {} }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(host.isRunning(installed.key), false);
    assert.equal(reg.plugins.getByKey(installed.key)?.status, 'ERROR');
    assert.equal(reg.plugins.getByKey(installed.key)?.enabled, false);
  } finally {
    await host.stopAll();
    reg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
