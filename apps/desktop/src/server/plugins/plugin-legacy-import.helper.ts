/**
 * @fileoverview Multi-harness plugin scanner & selective importer supporting
 * Antigravity (`~/.gemini/config/plugins`), Claude Code (`~/.claude/plugins`),
 * Codex (`~/.codex/{plugins,skills}`), and Cursor (`~/.cursor/plugins`).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type ExternalPluginHost = 'antigravity' | 'claude-code' | 'codex' | 'cursor';

export interface ExternalPluginCandidate {
  candidateId: string;
  sourceHost: ExternalPluginHost;
  name: string;
  description: string;
  sourceDir: string;
  skillsCount: number;
  rulesCount: number;
  mcpCount: number;
  mcpServerNames: string[];
  skippedWarnings: string[];
}

export interface LegacyPluginImportItem {
  id: string;
  sourceHost: ExternalPluginHost;
  installDir: string;
  skillsCount: number;
  rulesCount: number;
  mcpCount: number;
  mcpServerNames: string[];
  mcpConfigPath: string | null;
  skippedWarnings: string[];
}

function collectSkillsAndRules(srcDir: string) {
  const skills: string[] = [];
  const rules: string[] = [];
  const skillsSrc = join(srcDir, 'skills');
  const rulesSrc = join(srcDir, 'rules');

  if (existsSync(skillsSrc)) {
    if (existsSync(join(skillsSrc, 'SKILL.md'))) skills.push('skills/SKILL.md');
    for (const s of readdirSync(skillsSrc, { withFileTypes: true })) {
      if (!s.isFile() && existsSync(join(skillsSrc, s.name, 'SKILL.md'))) skills.push(`skills/${s.name}/SKILL.md`);
    }
  } else if (existsSync(join(srcDir, 'SKILL.md'))) {
    skills.push('SKILL.md');
  }

  if (existsSync(rulesSrc)) {
    for (const r of readdirSync(rulesSrc, { withFileTypes: true })) {
      if (!r.isDirectory() && r.name.toLowerCase().endsWith('.md')) rules.push(`rules/${r.name}`);
    }
  }

  const skippedWarnings: string[] = [];
  if (existsSync(join(srcDir, 'hooks', 'hooks.json')) || existsSync(join(srcDir, 'hooks.json'))) {
    skippedWarnings.push('hooks.json not imported (requires Tier 2 JS/TS adapter)');
  }
  const mcpCandidates = ['.mcp.json', 'mcp.json', 'mcp_config.json'].map((f) => join(srcDir, f));
  const mcpPath = mcpCandidates.find((p) => existsSync(p)) ?? null;
  let mcpServerNames: string[] = [];
  if (mcpPath) {
    try {
      const raw = JSON.parse(readFileSync(mcpPath, 'utf8')) as { mcpServers?: Record<string, unknown> } & Record<string, unknown>;
      const rec = raw.mcpServers && typeof raw.mcpServers === 'object' ? raw.mcpServers : raw;
      mcpServerNames = Object.keys(rec).filter((k) => k !== 'mcpServers' && typeof rec[k] === 'object' && rec[k] !== null);
    } catch { /* ignore malformed MCP config */ }
  } else if (existsSync(join(srcDir, 'binaries.json'))) {
    skippedWarnings.push('Antigravity-native binary MCP (binaries.json) is not portable outside Antigravity');
  }
  return { skills, rules, mcpPath, mcpServerNames, skippedWarnings };
}

function extractPluginDescription(srcDir: string, skills: string[], host: ExternalPluginHost): string {
  for (const rel of ['plugin.json', '.claude-plugin/plugin.json', 'package.json']) {
    const p = join(srcDir, rel);
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as { description?: unknown };
      if (typeof parsed.description === 'string' && parsed.description.trim()) return parsed.description.trim();
    } catch { /* ignore */ }
  }
  for (const s of skills) {
    const p = join(srcDir, s);
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, 'utf8');
      const m = raw.match(/^---\r?\n[\s\S]*?\bdescription:\s*(.+)\r?\n[\s\S]*?---/);
      if (m?.[1]?.trim()) return m[1].trim().replace(/^["']|["']$/g, '');
    } catch { /* ignore */ }
  }
  return `Imported from ${host} (${skills.length} skill(s)).`;
}

/** Scans Antigravity, Claude Code, Codex, and Cursor directories for importable plugin bundles. */
export function scanExternalHarnessPlugins(homeDir: string): ExternalPluginCandidate[] {
  const roots: Array<{ host: ExternalPluginHost; dir: string }> = [
    { host: 'antigravity', dir: join(homeDir, '.gemini', 'config', 'plugins') },
    { host: 'claude-code', dir: join(homeDir, '.claude', 'plugins') },
    { host: 'codex', dir: join(homeDir, '.codex', 'plugins') },
    { host: 'codex', dir: join(homeDir, '.codex', 'skills') },
    { host: 'cursor', dir: join(homeDir, '.cursor', 'plugins') },
  ];

  const out: ExternalPluginCandidate[] = [];
  for (const { host, dir } of roots) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile()) continue;
      const srcDir = join(dir, entry.name);
      const { skills, rules, mcpServerNames, skippedWarnings } = collectSkillsAndRules(srcDir);
      if (skills.length === 0 && rules.length === 0 && mcpServerNames.length === 0) continue;
      const safeName = entry.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
      const description = extractPluginDescription(srcDir, skills, host);
      out.push({
        candidateId: `${host}:${safeName}`,
        sourceHost: host,
        name: entry.name,
        description,
        sourceDir: srcDir,
        skillsCount: skills.length,
        rulesCount: rules.length,
        mcpCount: mcpServerNames.length,
        mcpServerNames,
        skippedWarnings,
      });
    }
  }
  return out;
}

/** Imports selected (or all) external harness plugins into Matrix Tier 1 bundles. */
export function importLegacyAntigravityPlugins(opts: {
  homeDir: string;
  targetPluginsDir: string;
  candidateIds?: string[];
}): { imported: LegacyPluginImportItem[] } {
  const candidates = scanExternalHarnessPlugins(opts.homeDir);
  const selected = opts.candidateIds?.length
    ? candidates.filter((c) => opts.candidateIds!.includes(c.candidateId))
    : candidates;

  mkdirSync(opts.targetPluginsDir, { recursive: true });
  const imported: LegacyPluginImportItem[] = [];

  for (const cand of selected) {
    const safeId = cand.sourceHost === 'antigravity'
      ? `legacy-${cand.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`
      : `${cand.sourceHost}-${cand.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
    const destDir = join(opts.targetPluginsDir, safeId);
    mkdirSync(destDir, { recursive: true });

    const { skills, rules, mcpPath, mcpServerNames, skippedWarnings } = collectSkillsAndRules(cand.sourceDir);
    if (existsSync(join(cand.sourceDir, 'skills'))) cpSync(join(cand.sourceDir, 'skills'), join(destDir, 'skills'), { recursive: true });
    else if (existsSync(join(cand.sourceDir, 'SKILL.md'))) cpSync(join(cand.sourceDir, 'SKILL.md'), join(destDir, 'SKILL.md'));
    if (existsSync(join(cand.sourceDir, 'rules'))) cpSync(join(cand.sourceDir, 'rules'), join(destDir, 'rules'), { recursive: true });

    const manifest = {
      id: safeId,
      name: cand.name,
      version: '1.0.0',
      description: `${cand.description}${skippedWarnings.length ? ` Note: ${skippedWarnings.join('; ')}.` : ''}`,
      tier: 1,
      permissions: [],
      contributes: { skills, rules },
    };
    writeFileSync(join(destDir, 'matrix-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
    imported.push({ id: safeId, sourceHost: cand.sourceHost, installDir: destDir, skillsCount: skills.length, rulesCount: rules.length, mcpCount: mcpServerNames.length, mcpServerNames, mcpConfigPath: mcpPath, skippedWarnings });
  }

  return { imported };
}
