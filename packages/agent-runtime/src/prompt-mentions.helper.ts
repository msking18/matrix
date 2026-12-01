/**
 * @fileoverview Extracts `@skill:`, `@mcp:`, `@folder:`, `@file:`, and bare `@<path>`
 * prompt mentions while ignoring email addresses and deduplicating targets.
 */
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

/** Structured mentions parsed from a user prompt without mangling prompt prose. */
export interface ParsedPromptMentions {
  cleanPrompt: string;
  filePaths: string[];
  folderPaths: string[];
  skillNames: string[];
  mcpServerIds: string[];
}

const MENTION_RE = /(^|[^\w])@(?:(skill|mcp|folder|file):)?(?:"([^"]+)"|'([^']+)'|([^\s,;!?()[\]{}<>"']+))/gi;

const normPath = (raw: string): string => {
  const s = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  return s === '.' || s === '..' ? s : s.replace(/\/+$/, '');
};

const stripTrailingPunct = (raw: string): string =>
  raw === '.' || raw === '..' || raw === './' ? raw : raw.replace(/[.:]+$/, '');

const addUnique = (list: string[], seen: Set<string>, value: string): void => {
  if (!value || seen.has(value)) return;
  seen.add(value);
  list.push(value);
};

function looksLikeRelativeFilePath(token: string): boolean {
  if (!token || token.startsWith('/') || /^[a-z]+:\/\//i.test(token)) return false;
  if (token.startsWith('./') || token.startsWith('../') || token.includes('/')) return true;
  return /^[^/]+\.[a-z0-9_-]{1,12}$/i.test(token);
}

function classifyOnDisk(workspaceDir: string | undefined, target: string): 'dir' | 'file' | null {
  if (!workspaceDir?.trim() || !target) return null;
  try {
    const abs = resolve(workspaceDir, target);
    if (!existsSync(abs)) return null;
    const st = statSync(abs);
    return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

/** Parses `@skill:`, `@mcp:`, `@folder:`, `@file:`, and bare `@<path>` mentions from `prompt`. */
export function parsePromptMentions(prompt: string, workspaceDir?: string): ParsedPromptMentions {
  const rawPrompt = String(prompt ?? '');
  const filePaths: string[] = [], folderPaths: string[] = [], skillNames: string[] = [], mcpServerIds: string[] = [];
  const seenFiles = new Set<string>(), seenFolders = new Set<string>(), seenSkills = new Set<string>(), seenMcps = new Set<string>();

  for (const match of rawPrompt.matchAll(MENTION_RE)) {
    const kind = match[2]?.toLowerCase();
    const quoted = match[3] ?? match[4];
    const token = quoted !== undefined ? quoted.trim() : stripTrailingPunct(match[5] ?? '');
    if (!token) continue;

    if (kind === 'skill') { addUnique(skillNames, seenSkills, token); continue; }
    if (kind === 'mcp') { addUnique(mcpServerIds, seenMcps, token); continue; }
    if (kind === 'folder') { addUnique(folderPaths, seenFolders, normPath(token)); continue; }
    if (kind === 'file') { addUnique(filePaths, seenFiles, normPath(token)); continue; }

    const slashNorm = token.replace(/\\/g, '/');
    const clean = normPath(slashNorm);
    if (!clean) continue;

    if (slashNorm.endsWith('/')) {
      addUnique(folderPaths, seenFolders, clean);
      continue;
    }
    const diskKind = classifyOnDisk(workspaceDir, clean);
    if (diskKind === 'dir') addUnique(folderPaths, seenFolders, clean);
    else if (diskKind === 'file' || looksLikeRelativeFilePath(slashNorm)) addUnique(filePaths, seenFiles, clean);
  }

  return { cleanPrompt: rawPrompt.trim(), filePaths, folderPaths, skillNames, mcpServerIds };
}
