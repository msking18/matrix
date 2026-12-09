/**
 * @fileoverview Automated Phase 10 modularity (`<= 300` lines/file) and SDK compliance
 * gate scanning `packages/`, `apps/`, `scripts/`, and `tests/`.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_LINES = 300;
const SCAN_ROOTS = ['packages', 'apps', 'scripts', 'tests'] as const;
const SOURCE_EXTS = new Set(['.ts', '.js', '.css', '.html']);
const IGNORED_DIRS = new Set(['node_modules', '.git', '.matrix', 'dist', 'build']);
const BANNED_SDK = `${'@google'}/generative-ai`;
const BANNED_IMPORT_RE = new RegExp(
  `(?:from\\s+['"]${BANNED_SDK}['"]|require\\(\\s*['"]${BANNED_SDK}['"]\\s*\\)|import\\(\\s*['"]${BANNED_SDK}['"]\\s*\\))`,
);

/** Single modularity or SDK compliance violation discovered by {@link runModularityAudit}. */
export interface ModularityViolation {
  file: string;
  reason: string;
}

/** Result summary returned by {@link runModularityAudit}. */
export interface ModularityAuditReport {
  checkedFiles: number;
  overLimitFiles: Array<{ file: string; lines: number }>;
  bannedSdkFiles: string[];
  violations: ModularityViolation[];
}

function walkFiles(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (IGNORED_DIRS.has(name)) continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkFiles(full, out);
    } else if (stat.isFile() && SOURCE_EXTS.has(extname(name).toLowerCase())) {
      out.push(full);
    }
  }
}

/** Audits every source file under `packages/`, `apps/`, `scripts/`, and `tests/`. */
export function runModularityAudit(rootDir = process.cwd()): ModularityAuditReport {
  const absRoot = resolve(rootDir);
  const files: string[] = [];
  for (const root of SCAN_ROOTS) walkFiles(join(absRoot, root), files);
  files.sort();

  const overLimitFiles: Array<{ file: string; lines: number }> = [];
  const bannedSdkFiles: string[] = [];
  const violations: ModularityViolation[] = [];

  for (const absPath of files) {
    const rel = relative(absRoot, absPath).replace(/\\/g, '/');
    const content = readFileSync(absPath, 'utf8');
    const lines = content.length === 0 ? 0 : content.replace(/\r?\n$/, '').split(/\r?\n/).length;
    if (lines > MAX_LINES) {
      overLimitFiles.push({ file: rel, lines });
      violations.push({ file: rel, reason: `${lines} lines exceeds max ${MAX_LINES}` });
    }
    if (BANNED_IMPORT_RE.test(content)) {
      bannedSdkFiles.push(rel);
      violations.push({ file: rel, reason: `Imports forbidden ${BANNED_SDK}` });
    }
  }

  return { checkedFiles: files.length, overLimitFiles, bannedSdkFiles, violations };
}

const isEntrypoint = process.argv[1]
  ? resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
  : false;

if (isEntrypoint) {
  const report = runModularityAudit(process.cwd());
  if (report.violations.length > 0) {
    for (const v of report.violations) console.error(`FAIL ${v.file}: ${v.reason}`);
    process.exit(1);
  }
  console.log(
    `PASS: Audited ${report.checkedFiles} files across packages/, apps/, scripts/, tests/ — 0 over ${MAX_LINES} lines, 0 forbidden SDK imports.`,
  );
}
