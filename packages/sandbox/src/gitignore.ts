/**
 * @fileoverview Hierarchical `.gitignore` and `.git/info/exclude` matcher with
 * per-directory caching and immutable directory exclusions (`.git`, `node_modules`, `.matrix`).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  compileGitignoreRule,
  matchesGitignoreRule,
  normalizeRelPath,
  parseGitignoreContent,
} from './gitignore-pattern.ts';
import type { CompiledGitignoreRule } from './gitignore-pattern.ts';

export { compileGitignoreRule, matchesGitignoreRule, normalizeRelPath, parseGitignoreContent };
export type { CompiledGitignoreRule };

/** Directory names that are unconditionally ignored at every nesting depth. */
export const IMMUTABLE_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.matrix',
]);

/** Hierarchical workspace ignore evaluator rooted at a project directory. */
export interface GitignoreMatcher {
  readonly rootDir: string;
  isIgnored(relPath: string, isDirectory: boolean): boolean;
}

function readRulesFile(absPath: string, baseDir: string): CompiledGitignoreRule[] {
  if (!existsSync(absPath)) return [];
  try {
    return parseGitignoreContent(readFileSync(absPath, 'utf8'), baseDir);
  } catch {
    return [];
  }
}

/**
 * Creates a cached hierarchical `.gitignore` matcher for `rootDir`.
 * Loads `.git/info/exclude` (if present) and `.gitignore` files lazily from
 * `rootDir` down to each visited parent directory.
 */
export function createGitignoreMatcher(rootDir: string): GitignoreMatcher {
  const absRoot = resolve(rootDir);
  const excludeRules = readRulesFile(join(absRoot, '.git', 'info', 'exclude'), '');
  const dirRulesCache = new Map<string, CompiledGitignoreRule[]>();
  const dirIgnoredCache = new Map<string, boolean>();

  function getDirRules(baseDir: string): CompiledGitignoreRule[] {
    const cached = dirRulesCache.get(baseDir);
    if (cached) return cached;
    const absIgnore = baseDir ? join(absRoot, ...baseDir.split('/'), '.gitignore') : join(absRoot, '.gitignore');
    const parsed = readRulesFile(absIgnore, baseDir);
    dirRulesCache.set(baseDir, parsed);
    return parsed;
  }

  function applyRuleList(
    rules: CompiledGitignoreRule[],
    normPath: string,
    isDirectory: boolean,
    currentIgnored: boolean,
  ): boolean {
    let ignored = currentIgnored;
    for (const rule of rules) {
      if (rule.directoryOnly && !isDirectory) continue;
      const relToBase = rule.baseDir ? normPath.slice(rule.baseDir.length + 1) : normPath;
      if (rule.regex.test(relToBase)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  }

  function evaluateDirect(normPath: string, parts: string[], isDirectory: boolean): boolean {
    let ignored = applyRuleList(excludeRules, normPath, isDirectory, false);
    ignored = applyRuleList(getDirRules(''), normPath, isDirectory, ignored);

    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      ignored = applyRuleList(getDirRules(prefix), normPath, isDirectory, ignored);
    }
    return ignored;
  }

  function isIgnored(relPath: string, isDirectory: boolean): boolean {
    const norm = normalizeRelPath(relPath);
    if (!norm) return false;

    const parts = norm.split('/');
    for (const segment of parts) {
      if (IMMUTABLE_IGNORED_DIRS.has(segment)) return true;
    }

    let ancestor = '';
    for (let i = 0; i < parts.length - 1; i++) {
      ancestor = ancestor ? `${ancestor}/${parts[i]}` : parts[i];
      let ancestorIgnored = dirIgnoredCache.get(ancestor);
      if (ancestorIgnored === undefined) {
        ancestorIgnored = evaluateDirect(ancestor, parts.slice(0, i + 1), true);
        dirIgnoredCache.set(ancestor, ancestorIgnored);
      }
      if (ancestorIgnored) return true;
    }

    if (isDirectory) {
      const cached = dirIgnoredCache.get(norm);
      if (cached !== undefined) return cached;
      const result = evaluateDirect(norm, parts, true);
      dirIgnoredCache.set(norm, result);
      return result;
    }

    return evaluateDirect(norm, parts, false);
  }

  return { rootDir: absRoot, isIgnored };
}
