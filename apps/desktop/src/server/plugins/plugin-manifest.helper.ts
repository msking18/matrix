/**
 * @fileoverview Parser, validator, containment guard, and SHA-256 integrity digest
 * calculator for `matrix-plugin.json` manifests (Tier 1 & Tier 2).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  ALL_PERMISSION_SCOPES,
  type PermissionScope,
  type PluginContributes,
  type PluginHookName,
  type PluginManifest,
} from '../../../../../packages/shared-types/src/index.ts';

const VALID_SCOPES = new Set<string>(ALL_PERMISSION_SCOPES);
const VALID_HOOKS = new Set<PluginHookName>([
  'beforeToolCall', 'afterToolCall', 'beforeTurn', 'afterTurn',
  'onTaskUpdate', 'onSwarmMessage', 'onWorkspaceOpen',
]);
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

/** Resolves a relative path inside `pluginDir`, throwing on path traversal. */
export function resolveContainedPluginPath(pluginDir: string, relPath: string): string {
  const root = resolve(pluginDir);
  if (!relPath || relPath.includes('\0') || relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw new Error(`Invalid plugin relative path: "${relPath}"`);
  }
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new Error(`Plugin path escapes plugin root: "${relPath}"`);
  }
  return target;
}

/** Validates a parsed JSON object as a {@link PluginManifest}. */
export function validatePluginManifest(raw: unknown, pluginDir: string): PluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('matrix-plugin.json must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!PLUGIN_ID_RE.test(id)) throw new Error(`Invalid plugin id "${id}" (expected lowercase alphanumeric/._-)`);
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id;
  const version = typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : '0.1.0';
  const tier = obj.tier === 2 ? 2 : 1;

  const rawPerms = Array.isArray(obj.permissions) ? obj.permissions : [];
  const permissions: PermissionScope[] = [];
  for (const p of rawPerms) {
    if (typeof p !== 'string' || !VALID_SCOPES.has(p)) {
      throw new Error(`Plugin "${id}" declares unknown permission scope "${String(p)}"`);
    }
    if (!permissions.includes(p as PermissionScope)) permissions.push(p as PermissionScope);
  }

  let entry: string | undefined;
  if (tier === 2) {
    if (typeof obj.entry !== 'string' || !obj.entry.trim()) {
      throw new Error(`Tier 2 plugin "${id}" requires a non-empty "entry" file path`);
    }
    entry = obj.entry.trim();
    const resolvedEntry = resolveContainedPluginPath(pluginDir, entry);
    if (!existsSync(resolvedEntry)) throw new Error(`Plugin "${id}" entry file not found: ${entry}`);
  }

  const contributes = (obj.contributes && typeof obj.contributes === 'object' && !Array.isArray(obj.contributes)
    ? obj.contributes
    : {}) as PluginContributes;

  if (Array.isArray(contributes.hooks)) {
    for (const h of contributes.hooks) {
      if (!VALID_HOOKS.has(h)) throw new Error(`Plugin "${id}" declares unknown hook "${String(h)}"`);
    }
  }
  for (const rel of [...(contributes.skills ?? []), ...(contributes.rules ?? []), ...(contributes.automations ?? [])]) {
    resolveContainedPluginPath(pluginDir, rel);
  }
  for (const t of contributes.themes ?? []) resolveContainedPluginPath(pluginDir, t.cssPath);
  for (const p of contributes.uiPanels ?? []) resolveContainedPluginPath(pluginDir, p.htmlPath);

  return {
    id,
    name,
    version,
    description: typeof obj.description === 'string' ? obj.description.trim() : '',
    author: typeof obj.author === 'string' ? obj.author.trim() : undefined,
    tier,
    permissions,
    ...(entry ? { entry } : {}),
    contributes,
  };
}

/** Loads `matrix-plugin.json` from `pluginDir` and computes its SHA-256 integrity digest. */
export function loadPluginManifestWithDigest(pluginDir: string): { manifest: PluginManifest; digest: string } {
  const manifestPath = join(resolve(pluginDir), 'matrix-plugin.json');
  if (!existsSync(manifestPath)) throw new Error(`Missing matrix-plugin.json in ${pluginDir}`);
  const rawText = readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(rawText) as unknown;
  const manifest = validatePluginManifest(parsed, pluginDir);

  const hash = createHash('sha256').update(rawText, 'utf8');
  if (manifest.tier === 2 && manifest.entry) {
    const entryPath = resolveContainedPluginPath(pluginDir, manifest.entry);
    hash.update('\0entry\0').update(readFileSync(entryPath));
  }
  return { manifest, digest: hash.digest('hex') };
}
