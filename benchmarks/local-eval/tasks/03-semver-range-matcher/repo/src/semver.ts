export interface Semver {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemver(raw: string): Semver {
  const clean = raw.trim().replace(/^v/, '');
  const parts = clean.split('.');
  if (parts.length !== 3) throw new Error(`Invalid semver: ${raw}`);
  const [major, minor, patch] = parts.map((p) => Number(p));
  if ([major, minor, patch].some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid semver: ${raw}`);
  }
  return { major: major!, minor: minor!, patch: patch! };
}

export function compareSemver(a: string | Semver, b: string | Semver): -1 | 0 | 1 {
  const va = typeof a === 'string' ? parseSemver(a) : a;
  const vb = typeof b === 'string' ? parseSemver(b) : b;
  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1;
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1;
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1;
  return 0;
}

export function satisfies(version: string, range: string): boolean {
  // BUG: only checks exact equality
  return compareSemver(version, range.trim()) === 0;
}
