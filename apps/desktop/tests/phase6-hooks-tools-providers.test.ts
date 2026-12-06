/**
 * @fileoverview Tests for Phase 6 Task 5: fail-closed policy hooks, fail-open observability, tools & providers.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PluginHookEngine } from '../src/server/plugins/plugin-hook-engine.ts';
import { PluginManagerService } from '../src/server/plugins/plugin-manager-service.ts';
import { PluginProcessHost } from '../src/server/plugins/plugin-process-host.ts';
import { GlobalRegistryService } from '../src/server/registry/global-registry-service.ts';

test('PluginHookEngine runs fail-closed beforeToolCall, fail-open observability, tools with DLP, and providers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-p6-hooks-'));
  const homeDir = join(dir, 'home');
  const srcDir = join(dir, 'policy-plugin');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(
    join(srcDir, 'plugin.mjs'),
    `export default {
  hooks: {
    beforeToolCall: (p) => {
      if (p.toolName === 'crash_tool') process.exit(9);
      if (p.toolName === 'blocked_tool') return { allow: false, reason: 'Denied by policy' };
      return { allow: true, mutatedArgs: { ...p.args, tagged: true } };
    },
    afterToolCall: () => { throw new Error('observe boom'); },
  },
  tools: {
    greet: (args) => ({ greeting: 'hi ' + args.name, secret: 'sk-1234567890abcdef1234567890abcdef' }),
  },
  providers: {
    custom_llm: { chat: (req) => ({ content: 'custom:' + req.prompt }) },
  },
};
`,
    'utf8',
  );
  writeFileSync(
    join(srcDir, 'matrix-plugin.json'),
    JSON.stringify({
      id: 'policy-pack',
      name: 'Policy Pack',
      version: '1.0.0',
      tier: 2,
      entry: 'plugin.mjs',
      permissions: ['hooks:policy', 'hooks:observe', 'tools:register', 'providers:register'],
      contributes: {
        hooks: ['beforeToolCall', 'afterToolCall'],
        tools: [{ name: 'greet', description: 'Greet', inputSchema: { type: 'object' } }],
        providers: [{ id: 'custom_llm', name: 'Custom LLM', models: ['custom-1'] }],
      },
    }),
    'utf8',
  );

  const reg = new GlobalRegistryService({ globalDbPath: join(dir, 'global.db'), masterPassphrase: 'test-passphrase-123' });
  const mgr = new PluginManagerService({ pluginsStore: reg.plugins, homeDir, globalPluginsDir: join(homeDir, '.matrix', 'plugins') });
  const host = new PluginProcessHost({ apiTokensStore: reg.apiTokens, pluginsStore: reg.plugins });
  const engine = new PluginHookEngine({ pluginManager: mgr, processHost: host, dlpFirewall: reg.vault.dlpFirewall });

  try {
    await mgr.installPlugin({ source: srcDir, scope: 'global', autoApprove: true });

    // 1. Policy hook mutates args and blocks denied tool
    const allowed = await engine.runBeforeToolCall({ toolName: 'read_file', args: { path: 'a.ts' } });
    assert.equal(allowed.allow, true);
    assert.equal(allowed.mutatedArgs?.tagged, true);

    const blocked = await engine.runBeforeToolCall({ toolName: 'blocked_tool', args: {} });
    assert.equal(blocked.allow, false);
    assert.equal(blocked.reason, 'Denied by policy');

    // 2. Fail-open observability never throws even if hook throws
    await engine.emitObservabilityHook('afterToolCall', { toolName: 'read_file' });

    // 3. Custom tool & custom provider
    const toolOut = (await engine.callPluginTool('policy-pack', 'greet', { name: 'Ada' })) as { greeting: string };
    assert.equal(toolOut.greeting, 'hi Ada');
    const provOut = (await engine.callPluginProviderChat('policy-pack', 'custom_llm', { prompt: 'yo' })) as { content: string };
    assert.equal(provOut.content, 'custom:yo');

    // 4. Crash in beforeToolCall fails CLOSED
    const crashed = await engine.runBeforeToolCall({ toolName: 'crash_tool', args: {} });
    assert.equal(crashed.allow, false);
    assert.ok(crashed.reason?.includes('failed closed'));
  } finally {
    engine.dispose();
    await host.stopAll();
    reg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
