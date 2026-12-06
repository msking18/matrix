/**
 * @fileoverview Isolated child-process JSON-RPC 2.0 worker runner for Matrix Tier 2 plugins.
 * Runs with zero direct SQLite/Vault access, receiving only a scoped `#3` API token.
 */
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

interface PluginModule {
  activate?: (ctx: { pluginId: string; apiUrl: string; apiToken: string; permissions: string[] }) => Promise<void> | void;
  deactivate?: () => Promise<void> | void;
  hooks?: Record<string, (payload: unknown) => Promise<unknown> | unknown>;
  tools?: Record<string, (args: unknown) => Promise<unknown> | unknown>;
  providers?: Record<string, { chat: (req: unknown) => Promise<unknown> | unknown }>;
}

let plugin: PluginModule | null = null;
let pluginCtx: { pluginId: string; apiUrl: string; apiToken: string; permissions: string[] } | null = null;

function writeResp(id: string | number | null, result?: unknown, error?: { code: number; message: string }) {
  const payload = error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function handleRpc(req: { id?: string | number | null; method?: string; params?: Record<string, unknown> }) {
  const id = req.id ?? null;
  const method = req.method ?? '';
  const p = req.params ?? {};

  try {
    if (method === 'init') {
      const entryPath = String(p.entryPath ?? '');
      const mod = (await import(pathToFileURL(entryPath).href)) as { default?: PluginModule } & PluginModule;
      plugin = (mod.default && typeof mod.default === 'object' ? mod.default : mod) as PluginModule;
      pluginCtx = {
        pluginId: String(p.pluginId ?? ''),
        apiUrl: String(p.apiUrl ?? ''),
        apiToken: String(p.apiToken ?? ''),
        permissions: Array.isArray(p.permissions) ? p.permissions.map(String) : [],
      };
      if (typeof plugin.activate === 'function') await plugin.activate(pluginCtx);
      writeResp(id, { ok: true });
      return;
    }

    if (!plugin) { writeResp(id, undefined, { code: -32002, message: 'Plugin not initialized' }); return; }

    if (method === 'hook') {
      const hookName = String(p.hookName ?? '');
      const fn = plugin.hooks?.[hookName];
      if (typeof fn !== 'function') { writeResp(id, null); return; }
      writeResp(id, await fn(p.payload));
      return;
    }

    if (method === 'tool.call') {
      const toolName = String(p.toolName ?? '');
      const fn = plugin.tools?.[toolName];
      if (typeof fn !== 'function') throw new Error(`Plugin tool "${toolName}" not found`);
      writeResp(id, await fn(p.args ?? {}));
      return;
    }

    if (method === 'provider.chat') {
      const providerId = String(p.providerId ?? '');
      const prov = plugin.providers?.[providerId];
      if (!prov || typeof prov.chat !== 'function') throw new Error(`Plugin provider "${providerId}" not found`);
      writeResp(id, await prov.chat(p.request));
      return;
    }

    if (method === 'shutdown') {
      if (typeof plugin.deactivate === 'function') await plugin.deactivate();
      writeResp(id, { ok: true });
      process.exit(0);
    }

    writeResp(id, undefined, { code: -32601, message: `Unknown method "${method}"` });
  } catch (err) {
    writeResp(id, undefined, { code: -32000, message: err instanceof Error ? err.message : String(err) });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed) as { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    void handleRpc(parsed);
  } catch {
    writeResp(null, undefined, { code: -32700, message: 'Parse error' });
  }
});
