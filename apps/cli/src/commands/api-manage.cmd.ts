/**
 * @fileoverview CLI handlers for `matrix tokens <list|create|revoke>` and
 * `matrix webhooks <list|create|delete>` via daemon API or standalone global registry.
 */
import { join } from 'node:path';
import type { PermissionScope } from '../../../../packages/shared-types/src/index.ts';
import { GlobalRegistryService } from '../../../desktop/src/server/registry/global-registry-service.ts';
import { tryAttachToDaemon } from './daemon-attach.helper.ts';
import type { CliSubcommandResult } from './models-config.cmd.ts';

export interface ApiManageOptions {
  cwd?: string;
  globalDir?: string;
  masterPassphrase?: string;
  standalone?: boolean;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}

function parseFlags(args: string[]) {
  const pos: string[] = [];
  const vals: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === '--json') { json = true; continue; }
    if (t.startsWith('--') && i + 1 < args.length) { vals[t] = args[++i]!; continue; }
    pos.push(t);
  }
  return { pos, vals, json };
}

/** Executes `matrix tokens <list|create|revoke>`. */
export async function runMatrixTokensCommand(args: string[], opts: ApiManageOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, vals, json } = parseFlags(rest);
  const attached = await tryAttachToDaemon({ cwd: opts.cwd ?? process.cwd(), standalone: opts.standalone, env: opts.env, fetchFn: opts.fetchFn });
  const reg = attached ? null : new GlobalRegistryService({
    globalDbPath: opts.globalDir ? join(opts.globalDir, 'global.db') : undefined,
    masterPassphrase: opts.masterPassphrase,
  });

  try {
    if (!sub || sub === 'list') {
      const tokens = attached ? (await attached.client.listTokens()).tokens : reg!.apiTokens.listTokens();
      if (json) return { exitCode: 0, stdout: JSON.stringify(tokens, null, 2), stderr: '' };
      const lines = tokens.map((t) => `${t.id} | ${t.name} | ${t.tokenPrefix}... | ${t.scopes.join(',')} | ${t.revokedAt ? 'REVOKED' : 'ACTIVE'}`);
      return { exitCode: 0, stdout: lines.length ? lines.join('\n') : '(no scoped API tokens)', stderr: '' };
    }
    if (sub === 'create') {
      const name = pos[0] || vals['--name'] || '';
      const scopes = (vals['--scopes'] ?? '').split(',').map((s) => s.trim()).filter(Boolean) as PermissionScope[];
      const workspaceIds = vals['--workspaces'] ? vals['--workspaces'].split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const created = attached
        ? await attached.client.createToken({ name, scopes, workspaceIds })
        : reg!.apiTokens.createToken({ name, scopes, workspaceIds });
      if (json) return { exitCode: 0, stdout: JSON.stringify(created, null, 2), stderr: '' };
      return { exitCode: 0, stdout: `Created token ${created.record.id} (${created.record.name})\nToken (shown once): ${created.plaintextToken}`, stderr: '' };
    }
    if (sub === 'revoke') {
      const tokenId = pos[0] || '';
      const ok = attached ? (await attached.client.revokeToken(tokenId)).ok : reg!.apiTokens.revokeToken(tokenId);
      return { exitCode: ok ? 0 : 1, stdout: json ? JSON.stringify({ ok, tokenId }) : (ok ? `Revoked token ${tokenId}` : ''), stderr: ok ? '' : `Token not found: ${tokenId}` };
    }
    return { exitCode: 2, stdout: '', stderr: `Unknown tokens subcommand "${sub}". Expected: list, create, revoke` };
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  } finally {
    reg?.close();
  }
}

/** Executes `matrix webhooks <list|create|delete>`. */
export async function runMatrixWebhooksCommand(args: string[], opts: ApiManageOptions = {}): Promise<CliSubcommandResult> {
  const [sub, ...rest] = args;
  const { pos, vals, json } = parseFlags(rest);
  const attached = await tryAttachToDaemon({ cwd: opts.cwd ?? process.cwd(), standalone: opts.standalone, env: opts.env, fetchFn: opts.fetchFn });
  const reg = attached ? null : new GlobalRegistryService({
    globalDbPath: opts.globalDir ? join(opts.globalDir, 'global.db') : undefined,
    masterPassphrase: opts.masterPassphrase,
  });

  try {
    if (!sub || sub === 'list') {
      const hooks = attached ? (await attached.client.listWebhooks()).webhooks : reg!.webhooks.listWebhooks();
      if (json) return { exitCode: 0, stdout: JSON.stringify(hooks, null, 2), stderr: '' };
      const lines = hooks.map((h) => `${h.id} | ${h.name} | ${h.direction} | ${h.topics.join(',')} | ${h.enabled ? 'ON' : 'OFF'}`);
      return { exitCode: 0, stdout: lines.length ? lines.join('\n') : '(no webhooks)', stderr: '' };
    }
    if (sub === 'create') {
      const name = pos[0] || vals['--name'] || '';
      const direction = (vals['--direction'] ?? 'outbound') as 'inbound' | 'outbound';
      const input = {
        name,
        direction,
        targetUrl: vals['--url'] ?? null,
        workspaceId: vals['--workspace'] ?? null,
        automationId: vals['--automation'] ?? null,
        topics: vals['--topics'] ? vals['--topics'].split(',').map((s) => s.trim()).filter(Boolean) : ['*'],
      };
      const created = attached ? await attached.client.createWebhook(input) : reg!.webhooks.createWebhook(input);
      if (json) return { exitCode: 0, stdout: JSON.stringify(created, null, 2), stderr: '' };
      return { exitCode: 0, stdout: `Created webhook ${created.record.id} (${created.record.direction})\nSecret (shown once): ${created.plaintextSecret}`, stderr: '' };
    }
    if (sub === 'delete') {
      const hookId = pos[0] || '';
      const ok = attached ? (await attached.client.deleteWebhook(hookId)).ok : reg!.webhooks.deleteWebhook(hookId);
      return { exitCode: ok ? 0 : 1, stdout: json ? JSON.stringify({ ok, hookId }) : (ok ? `Deleted webhook ${hookId}` : ''), stderr: ok ? '' : `Webhook not found: ${hookId}` };
    }
    return { exitCode: 2, stdout: '', stderr: `Unknown webhooks subcommand "${sub}". Expected: list, create, delete` };
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
  } finally {
    reg?.close();
  }
}
