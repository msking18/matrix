/**
 * @fileoverview Plugin source installer supporting local directories, dev symlinks,
 * `.tar.gz`/`.zip` archives, Git URLs, and JSON registry manifests.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadPluginManifestWithDigest } from './plugin-manifest.helper.ts';

export interface InstallSourceResult {
  installDir: string;
  installSource: string;
  id: string;
}

async function resolveRegistrySource(rawSource: string): Promise<string> {
  const [loc, pluginId] = rawSource.replace(/^registry:\/\//i, '').split('#');
  if (!pluginId) throw new Error('Registry source must include #<pluginId>');
  let text: string;
  if (/^https?:\/\//i.test(loc)) {
    const res = await fetch(loc, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Registry fetch failed (${res.status}) for ${loc}`);
    text = await res.text();
  } else {
    text = readFileSync(resolve(loc), 'utf8');
  }
  const parsed = JSON.parse(text) as { plugins?: Array<{ id?: string; source?: string }> };
  const entry = parsed.plugins?.find((p) => p.id === pluginId);
  if (!entry?.source) throw new Error(`Plugin "${pluginId}" not found in registry "${loc}"`);
  return entry.source;
}

/** Stages a plugin from local path, symlink, archive, git URL, or JSON registry into `targetRoot`. */
export async function installPluginFromSource(opts: {
  source: string;
  targetRoot: string;
  symlink?: boolean;
}): Promise<InstallSourceResult> {
  let src = opts.source.trim();
  if (!src) throw new Error('Plugin source must be non-empty');
  if (src.startsWith('registry://') || (src.includes('.json#') && !existsSync(resolve(src)))) {
    src = await resolveRegistrySource(src);
  }

  mkdirSync(opts.targetRoot, { recursive: true });
  const stageDir = join(opts.targetRoot, `.tmp-stage-${Date.now().toString(36)}`);
  rmSync(stageDir, { recursive: true, force: true });

  try {
    const isGit = src.startsWith('git+') || src.endsWith('.git') || (/^https?:\/\//i.test(src) && !/\.(tar\.gz|tgz|zip)$/i.test(src));
    if (isGit) {
      const gitUrl = src.replace(/^git\+/, '');
      execFileSync('git', ['clone', '--depth', '1', gitUrl, stageDir], { timeout: 20_000, stdio: 'ignore', windowsHide: true });
    } else if (/\.(tar\.gz|tgz|zip)$/i.test(src) && existsSync(resolve(src))) {
      mkdirSync(stageDir, { recursive: true });
      execFileSync('tar', ['-xf', resolve(src), '-C', stageDir], { timeout: 15_000, stdio: 'ignore', windowsHide: true });
    } else {
      const absSrc = resolve(src);
      if (!existsSync(absSrc) || !statSync(absSrc).isDirectory()) {
        throw new Error(`Plugin source directory not found: ${src}`);
      }
      const { manifest } = loadPluginManifestWithDigest(absSrc);
      const finalDir = join(opts.targetRoot, manifest.id);
      rmSync(finalDir, { recursive: true, force: true });
      if (opts.symlink) {
        symlinkSync(absSrc, finalDir, process.platform === 'win32' ? 'junction' : 'dir');
        return { installDir: finalDir, installSource: `symlink:${absSrc}`, id: manifest.id };
      }
      cpSync(absSrc, finalDir, { recursive: true });
      return { installDir: finalDir, installSource: `local:${absSrc}`, id: manifest.id };
    }

    const { manifest } = loadPluginManifestWithDigest(stageDir);
    const finalDir = join(opts.targetRoot, manifest.id);
    rmSync(finalDir, { recursive: true, force: true });
    cpSync(stageDir, finalDir, { recursive: true });
    return { installDir: finalDir, installSource: src, id: manifest.id };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
