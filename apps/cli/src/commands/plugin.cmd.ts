/**
 * @fileoverview CLI command handler for `matrix plugin <list|install|enable|disable|uninstall|inspect|import-legacy>`.
 */
import { join, resolve } from 'node:path';
import type { PluginScope } from '../../../../packages/shared-types/src/index.ts';
import { PluginManagerService } from '../../../desktop/src/server/plugins/plugin-manager-service.ts';
import { GlobalRegistryService } from '../../../desktop/src/server/registry/global-registry-service.ts';
import type { CliSubcommandResult } from './models-config.cmd.ts';

export interface PluginCliOptions {
  cwd?: string;
  globalDir?: string;
  masterPassphrase?: string;
}

function parsePluginArgs(args: string[]) {
  const pos: string[] = [];
  const vals: Record<string, string> = {};
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === '--json' || t === '--symlink' || t === '--yes' || t === '-y') { bools.add(t); continue; }
    if (t.startsWith('--') && i + 1 < args.length) { vals[t] = args[++i]!; continue; }
    pos.push(t);
  }
  return { pos, vals, bools };
}

/** Executes `matrix plugin <subcommand>`. */
export async function runMatrixPluginCommand(args: string[], opts: PluginCliOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, vals, bools } = parsePluginArgs(rest);
  const json = bools.has('--json');
  const cwd = resolve(opts.cwd ?? process.cwd());
  const reg = new GlobalRegistryService({
    globalDbPath: opts.globalDir ? join(opts.globalDir, 'global.db') : undefined,
    masterPassphrase: opts.masterPassphrase,
  });
  const mgr = new PluginManagerService({
    pluginsStore: reg.plugins,
    globalPluginsDir: opts.globalDir ? join(opts.globalDir, 'plugins') : undefined,
  });

  try {
    if (!sub || sub === 'list') {
      const plugins = mgr.listPlugins(cwd);
      if (json) return { exitCode: 0, stdout: JSON.stringify(plugins, null, 2), stderr: '' };
      const lines = plugins.map((p) => `${p.id} (${p.scope}, tier ${p.tier}) | ${p.version} | ${p.status}`);
      return { exitCode: 0, stdout: lines.length ? lines.join('\n') : '(no plugins installed)', stderr: '' };
    }
    if (sub === 'install') {
      const source = pos[0] || '';
      const scope = (vals['--scope'] === 'workspace' ? 'workspace' : 'global') as PluginScope;
      const rec = await mgr.installPlugin({
        source,
        scope,
        workspaceDir: scope === 'workspace' ? cwd : null,
        symlink: bools.has('--symlink'),
        autoApprove: bools.has('--yes') || bools.has('-y'),
      });
      if (json) return { exitCode: 0, stdout: JSON.stringify(rec, null, 2), stderr: '' };
      return { exitCode: 0, stdout: `Installed ${rec.id} (${rec.status}) at ${rec.installDir}`, stderr: '' };
    }
    if (sub === 'enable') {
      const rec = mgr.approveAndEnable(pos[0] || '', undefined, cwd);
      return { exitCode: 0, stdout: json ? JSON.stringify(rec, null, 2) : `Enabled ${rec.id} (${rec.status})`, stderr: '' };
    }
    if (sub === 'disable') {
      const rec = mgr.disablePlugin(pos[0] || '', cwd);
      return { exitCode: 0, stdout: json ? JSON.stringify(rec, null, 2) : `Disabled ${rec.id}`, stderr: '' };
    }
    if (sub === 'uninstall') {
      const res = mgr.uninstallPlugin(pos[0] || '', cwd);
      return { exitCode: res.removed ? 0 : 1, stdout: json ? JSON.stringify(res) : (res.removed ? `Uninstalled ${pos[0]}` : ''), stderr: res.removed ? '' : `Plugin not found: ${pos[0]}` };
    }
    if (sub === 'inspect') {
      const rec = mgr.listPlugins(cwd).find((p) => p.id === pos[0] || p.key === pos[0]);
      if (!rec) return { exitCode: 1, stdout: '', stderr: `Plugin not found: ${pos[0]}` };
      return { exitCode: 0, stdout: JSON.stringify(rec, null, 2), stderr: '' };
    }
    if (sub === 'import-legacy') {
      const res = mgr.importLegacyPlugins();
      return { exitCode: 0, stdout: json ? JSON.stringify(res, null, 2) : `Imported ${res.imported.length} legacy plugin(s).`, stderr: '' };
    }
    return { exitCode: 2, stdout: '', stderr: `Unknown plugin subcommand "${sub}".` };
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  } finally {
    reg.close();
  }
}
