/**
 * @fileoverview Zero-dependency release notifier polling `releases.json` (with GitHub
 * Releases API fallback), 12-hour caching, platform asset matching, and dismissal state.
 */
import type { DatabaseSync } from 'node:sqlite';
import { MATRIX_VERSION } from '../../../../../packages/shared-types/src/index.ts';
import type { MatrixSettings } from './matrix-settings.helper.ts';

const RELEASE_STATE_KEY = 'release_state';
const DEFAULT_FEED_URL = 'https://matrix-website-4s7.pages.dev/data/releases.json';
const DEFAULT_GITHUB_REPO = 'msking18/matrix';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;

/** Downloadable installer/archive metadata for a release. */
export interface ReleaseAsset {
  platform: string; arch: string; filename: string; url: string; sha256?: string; sizeBytes?: number;
}

/** Normalized release entry shared between `releases.json` and GitHub Releases fallback. */
export interface ReleaseEntry {
  version: string; tag: string; publishedAt: string; headline: string; highlights: string[];
  breakingChanges?: string[]; releaseUrl: string; checksumsUrl?: string;
  assets: ReleaseAsset[]; recommendedAsset?: ReleaseAsset | null;
}

/** Result returned by {@link ReleaseNotifierService.checkForUpdates}. */
export interface ReleaseCheckResult {
  currentVersion: string; latestVersion: string | null; updateAvailable: boolean;
  dismissedVersion: string | null; checkedAt: string | null;
  source: 'feed' | 'github' | 'cache' | 'none'; error: string | null;
  latestRelease: ReleaseEntry | null; previousReleases: ReleaseEntry[];
}

interface PersistedReleaseState {
  checkedAt: string | null; dismissedVersion: string | null;
  source: 'feed' | 'github' | 'none'; releases: ReleaseEntry[];
}

/** Options for {@link ReleaseNotifierService}. */
export interface ReleaseNotifierOptions {
  rawDb: DatabaseSync; getSettings: () => Pick<MatrixSettings, 'updateCheckEnabled'>;
  feedUrl?: string; githubRepo?: string; fetchImpl?: typeof fetch;
  currentVersion?: string; platform?: NodeJS.Platform; arch?: string;
}

function parseSemverParts(input: string): { major: number; minor: number; patch: number; pre: string } | null {
  const m = String(input ?? '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? '' } : null;
}

/** Compares two semantic version strings (`-1`, `0`, or `1`). Releases outrank prereleases. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemverParts(a), pb = parseSemverParts(b);
  if (!pa || !pb) return a === b ? 0 : (a < b ? -1 : 1);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre === pb.pre ? 0 : (pa.pre < pb.pre ? -1 : 1);
}

function inferPlatformAndArch(filename: string): { platform: string; arch: string } {
  const lower = filename.toLowerCase();
  const platform = lower.endsWith('.exe') || lower.includes('win') ? 'win32'
    : lower.endsWith('.dmg') || lower.includes('mac') || lower.includes('darwin') ? 'darwin'
      : lower.endsWith('.appimage') || lower.includes('linux') ? 'linux' : 'unknown';
  const arch = lower.includes('arm64') || lower.includes('aarch64') ? 'arm64'
    : lower.includes('x64') || lower.includes('x86_64') || lower.includes('amd64') ? 'x64' : 'any';
  return { platform, arch };
}

const normPlatform = (p: string): string => {
  const l = p.toLowerCase();
  return l === 'win' || l === 'windows' || l === 'win32' ? 'win32'
    : l === 'mac' || l === 'macos' || l === 'darwin' ? 'darwin' : l === 'linux' ? 'linux' : l;
};

const normArch = (a: string): string => {
  const l = a.toLowerCase();
  return l === 'x86_64' || l === 'amd64' || l === 'x64' ? 'x64'
    : l === 'aarch64' || l === 'arm64' ? 'arm64' : l;
};

/** Selects the best matching installer asset for the given OS platform and CPU architecture. */
export function resolveAssetForPlatform(
  assets: ReleaseAsset[],
  platform: string = process.platform,
  arch: string = process.arch,
): ReleaseAsset | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const tp = normPlatform(platform), ta = normArch(arch);
  const normalized = assets.map((asset) => {
    const inferred = inferPlatformAndArch(asset.filename || asset.url);
    return {
      asset,
      p: asset.platform && asset.platform !== 'unknown' ? normPlatform(asset.platform) : inferred.platform,
      a: asset.arch && asset.arch !== 'any' ? normArch(asset.arch) : inferred.arch,
    };
  });
  return normalized.find((x) => x.p === tp && x.a === ta)?.asset
    ?? normalized.find((x) => x.p === tp && x.a === 'any')?.asset
    ?? normalized.find((x) => x.p === tp)?.asset ?? null;
}

function extractHighlights(body: string): string[] {
  return String(body ?? '').split(/\r?\n/)
    .map((line) => line.match(/^\s*[-*]\s+(.+)$/)?.[1]?.trim() ?? '')
    .filter(Boolean).slice(0, 12);
}

function normalizeRelease(raw: Record<string, unknown>, fallbackRepo: string): ReleaseEntry | null {
  const rawTag = String(raw.tag ?? raw.tag_name ?? '').trim();
  const rawVersion = String(raw.version ?? rawTag).trim().replace(/^v/i, '');
  if (!rawVersion) return null;
  const tag = rawTag || `v${rawVersion}`;
  const assets: ReleaseAsset[] = (Array.isArray(raw.assets) ? raw.assets : []).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const a = item as Record<string, unknown>;
    const filename = String(a.filename ?? a.name ?? '').trim();
    const url = String(a.url ?? a.browser_download_url ?? '').trim();
    if (!filename || !url) return [];
    const inferred = inferPlatformAndArch(filename);
    const size = typeof a.sizeBytes === 'number' ? a.sizeBytes : (typeof a.size === 'number' ? a.size : undefined);
    return [{
      platform: typeof a.platform === 'string' && a.platform ? a.platform : inferred.platform,
      arch: typeof a.arch === 'string' && a.arch ? a.arch : inferred.arch,
      filename, url,
      ...(typeof a.sha256 === 'string' && a.sha256 ? { sha256: a.sha256 } : {}),
      ...(size !== undefined ? { sizeBytes: size } : {}),
    }];
  });
  const highlights = Array.isArray(raw.highlights)
    ? raw.highlights.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
    : extractHighlights(String(raw.body ?? ''));
  const breakingChanges = Array.isArray(raw.breakingChanges)
    ? raw.breakingChanges.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
    : undefined;
  return {
    version: rawVersion, tag,
    publishedAt: String(raw.publishedAt ?? raw.published_at ?? '').trim(),
    headline: String(raw.headline ?? raw.name ?? `Matrix ${tag}`).trim(),
    highlights,
    ...(breakingChanges?.length ? { breakingChanges } : {}),
    releaseUrl: String(raw.releaseUrl ?? raw.html_url ?? `https://github.com/${fallbackRepo}/releases/tag/${encodeURIComponent(tag)}`).trim(),
    ...(typeof raw.checksumsUrl === 'string' && raw.checksumsUrl ? { checksumsUrl: raw.checksumsUrl } : {}),
    assets,
  };
}

/** Zero-dependency update notifier using `releases.json` with GitHub Releases fallback. */
export class ReleaseNotifierService {
  readonly #rawDb: DatabaseSync;
  readonly #getSettings: () => Pick<MatrixSettings, 'updateCheckEnabled'>;
  readonly #feedUrl: string;
  readonly #githubRepo: string;
  readonly #fetchImpl: typeof fetch;
  readonly #currentVersion: string;
  readonly #platform: string;
  readonly #arch: string;

  constructor(opts: ReleaseNotifierOptions) {
    this.#rawDb = opts.rawDb;
    this.#getSettings = opts.getSettings;
    this.#feedUrl = opts.feedUrl?.trim() || process.env.MATRIX_RELEASES_URL?.trim() || DEFAULT_FEED_URL;
    this.#githubRepo = opts.githubRepo?.trim() || DEFAULT_GITHUB_REPO;
    this.#fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.#currentVersion = opts.currentVersion?.trim() || MATRIX_VERSION;
    this.#platform = opts.platform ?? process.platform;
    this.#arch = opts.arch ?? process.arch;
  }

  #readState(): PersistedReleaseState {
    try {
      const row = this.#rawDb.prepare('SELECT value_json FROM user_settings WHERE key = ?').get(RELEASE_STATE_KEY) as { value_json?: string } | undefined;
      if (!row?.value_json) return { checkedAt: null, dismissedVersion: null, source: 'none', releases: [] };
      const p = JSON.parse(row.value_json) as Partial<PersistedReleaseState>;
      return {
        checkedAt: typeof p.checkedAt === 'string' ? p.checkedAt : null,
        dismissedVersion: typeof p.dismissedVersion === 'string' ? p.dismissedVersion : null,
        source: p.source === 'feed' || p.source === 'github' ? p.source : 'none',
        releases: Array.isArray(p.releases) ? p.releases : [],
      };
    } catch {
      return { checkedAt: null, dismissedVersion: null, source: 'none', releases: [] };
    }
  }

  #writeState(state: PersistedReleaseState): void {
    this.#rawDb.exec('CREATE TABLE IF NOT EXISTS user_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);');
    this.#rawDb.prepare(
      `INSERT INTO user_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(RELEASE_STATE_KEY, JSON.stringify(state), new Date().toISOString());
  }

  #buildResult(state: PersistedReleaseState, source: ReleaseCheckResult['source'], error: string | null): ReleaseCheckResult {
    const sorted = [...state.releases]
      .map((r) => ({ ...r, recommendedAsset: resolveAssetForPlatform(r.assets, this.#platform, this.#arch) }))
      .sort((a, b) => compareSemver(b.version, a.version));
    const latestRelease = sorted[0] ?? null;
    const latestVersion = latestRelease?.version ?? null;
    return {
      currentVersion: this.#currentVersion, latestVersion,
      updateAvailable: Boolean(latestVersion && compareSemver(latestVersion, this.#currentVersion) > 0),
      dismissedVersion: state.dismissedVersion, checkedAt: state.checkedAt,
      source, error, latestRelease, previousReleases: sorted.slice(1),
    };
  }

  async #fetchJson(url: string): Promise<unknown> {
    const res = await this.#fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': `Matrix-Desktop/${this.#currentVersion}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return res.json();
  }

  /** Checks for newer Matrix releases using the 12-hour cache unless `force: true`. */
  async checkForUpdates(opts?: { force?: boolean }): Promise<ReleaseCheckResult> {
    const state = this.#readState();
    if (!opts?.force) {
      if (process.env.MATRIX_DISABLE_UPDATE_CHECK === 'true' || this.#getSettings().updateCheckEnabled === false) {
        return this.#buildResult(state, state.releases.length > 0 ? 'cache' : 'none', null);
      }
      if (state.checkedAt && Date.now() - Date.parse(state.checkedAt) < CACHE_TTL_MS) {
        return this.#buildResult(state, 'cache', null);
      }
    }

    const errors: string[] = [];
    for (const source of ['feed', 'github'] as const) {
      try {
        const url = source === 'feed'
          ? this.#feedUrl
          : `https://api.github.com/repos/${this.#githubRepo}/releases?per_page=10`;
        const payload = await this.#fetchJson(url) as { releases?: unknown[] } | unknown[];
        const list = source === 'feed'
          ? (Array.isArray(payload) ? payload : (Array.isArray(payload?.releases) ? payload.releases : null))
          : (Array.isArray(payload) ? payload : null);
        if (!list) throw new Error(`Invalid ${source} release payload`);
        const releases = list
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && (source === 'feed' || !x.draft)))
          .map((x) => normalizeRelease(x, this.#githubRepo))
          .filter((x): x is ReleaseEntry => Boolean(x));
        const next: PersistedReleaseState = { checkedAt: new Date().toISOString(), dismissedVersion: state.dismissedVersion, source, releases };
        this.#writeState(next);
        return this.#buildResult(next, source, null);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return this.#buildResult(state, state.releases.length > 0 ? 'cache' : 'none', errors.join(' | '));
  }

  /** Persists a dismissed version so the startup update badge stays hidden for that release. */
  dismissUpdate(version: string): { dismissedVersion: string } {
    const clean = String(version ?? '').trim().replace(/^v/i, '');
    const state = this.#readState();
    this.#writeState({ ...state, dismissedVersion: clean || null });
    return { dismissedVersion: clean };
  }
}
