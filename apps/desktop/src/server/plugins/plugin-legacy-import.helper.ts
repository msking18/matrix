/**
 * @fileoverview Explicit one-time importer converting legacy `~/.gemini/config/plugins/*`
 * skills and rules into Matrix Tier 1 `matrix-plugin.json` bundles under `~/.matrix/plugins/`.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LegacyPluginImportItem {
  id: string;
  installDir: string;
  skillsCount: number;
  rulesCount: number;
  skippedWarnings: string[];
}

/** Imports legacy Antigravity plugin folders into Matrix Tier 1 plugin bundles. */
export function importLegacyAntigravityPlugins(opts: {
  homeDir: string;
  targetPluginsDir: string;
}): { imported: LegacyPluginImportItem[] } {
  const legacyRoot = join(opts.homeDir, '.gemini', 'config', 'plugins');
  if (!existsSync(legacyRoot)) return { imported: [] };

  mkdirSync(opts.targetPluginsDir, { recursive: true });
  const imported: LegacyPluginImportItem[] = [];

  for (const entry of readdirSync(legacyRoot, { withFileTypes: true })) {
    if (entry.isFile()) continue;
    const srcDir = join(legacyRoot, entry.name);
    const skillsSrc = join(srcDir, 'skills');
    const rulesSrc = join(srcDir, 'rules');
    const hasSkills = existsSync(skillsSrc);
    const hasRules = existsSync(rulesSrc);
    if (!hasSkills && !hasRules) continue;

    const safeId = `legacy-${entry.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
    const destDir = join(opts.targetPluginsDir, safeId);
    mkdirSync(destDir, { recursive: true });

    const skills: string[] = [];
    if (hasSkills) {
      cpSync(skillsSrc, join(destDir, 'skills'), { recursive: true });
      if (existsSync(join(destDir, 'skills', 'SKILL.md'))) skills.push('skills/SKILL.md');
      for (const s of readdirSync(join(destDir, 'skills'), { withFileTypes: true })) {
        if (!s.isFile() && existsSync(join(destDir, 'skills', s.name, 'SKILL.md'))) {
          skills.push(`skills/${s.name}/SKILL.md`);
        }
      }
    }

    const rules: string[] = [];
    if (hasRules) {
      cpSync(rulesSrc, join(destDir, 'rules'), { recursive: true });
      for (const r of readdirSync(join(destDir, 'rules'), { withFileTypes: true })) {
        if (!r.isDirectory() && r.name.toLowerCase().endsWith('.md')) {
          rules.push(`rules/${r.name}`);
        }
      }
    }

    const skippedWarnings: string[] = [];
    if (existsSync(join(srcDir, 'hooks', 'hooks.json')) || existsSync(join(srcDir, 'hooks.json'))) {
      skippedWarnings.push('hooks.json not imported (requires Tier 2 JS/TS adapter)');
    }
    if (existsSync(join(srcDir, '.mcp.json')) || existsSync(join(srcDir, 'mcp.json'))) {
      skippedWarnings.push('.mcp.json not imported (use MCP Import Wizard)');
    }

    const manifest = {
      id: safeId,
      name: `${entry.name} (Imported)`,
      version: '1.0.0',
      description: `Imported from legacy Antigravity plugin "${entry.name}".${skippedWarnings.length ? ` Note: ${skippedWarnings.join('; ')}.` : ''}`,
      tier: 1,
      permissions: [],
      contributes: { skills, rules },
    };
    writeFileSync(join(destDir, 'matrix-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
    imported.push({ id: safeId, installDir: destDir, skillsCount: skills.length, rulesCount: rules.length, skippedWarnings });
  }

  return { imported };
}
