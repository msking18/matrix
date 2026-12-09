/**
 * @fileoverview Design-system token & hygiene gate for `apps/desktop/src/ui/`.
 * Validates required `--mx-*` tokens in all 5 `theme-*.css` files and blocks
 * hardcoded colors, legacy tokens, inline color/size styles, and emoji glyphs
 * in migrated UI files (all files when `--strict` is passed).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const THEMES = ['graphite', 'ink', 'contrast', 'dusk', 'mochi'] as const;
const REQUIRED_THEME_TOKENS = [
  '--mx-canvas', '--mx-panel', '--mx-raised', '--mx-overlay',
  '--mx-line-subtle', '--mx-line', '--mx-line-strong', '--mx-line-control',
  '--mx-ink-1', '--mx-ink-2', '--mx-ink-3', '--mx-ink-inverse',
  '--mx-sel', '--mx-focus',
  '--mx-prov-anthropic', '--mx-prov-gemini', '--mx-prov-openai', '--mx-prov-open', '--mx-prov-local',
  '--mx-ok', '--mx-warn', '--mx-danger', '--mx-tint-warn', '--mx-tint-danger',
  '--mx-grp-1', '--mx-grp-2', '--mx-grp-3', '--mx-grp-4', '--mx-grp-5', '--mx-grp-6',
  '--mx-scrim', '--mx-shadow-float', '--mx-r-data', '--mx-r-control', '--mx-r-float',
] as const;

const LEGACY_TOKEN_RE = /--(?:bg-(?:canvas|surface-lowest|surface-low|surface|glass|glass-elevated|elevated|hover)|border-(?:hairline|specular|focus)|blur-glass|shadow-(?:glass|amber)|text-(?:primary|secondary|muted)|accent-(?:primary|primary-bright|gold|gemini|anthropic|openai|openrouter|local|danger)|radius-(?:sm|md|lg))\b/;
const RAW_COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(/;
const INLINE_STYLE_RE = /\bstyle\s*[:=]\s*\{[^}]*(?:color|background|fontSize|width|height|padding|margin|border)/;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

// Legacy files awaiting migration in Phases 3-6 (removed from this set as each view migrates).
const LEGACY_ALLOW_PREFIXES: string[] = []; // All views migrated; the gate is now strict everywhere.

const EXEMPT_MIGRATED = new Set([
  'components/icon.js', 'components/dom.js', 'components/provider.js', 'components/state-registry.js',
  'components/shell-dock.js', 'components/command-palette.js', 'components/window-controls.js',
  'components/project-bar.js', 'components/sidebar-background-tasks.js', 'components/shell-bootstrap.js',
  'components/mx-primitives.js', 'components/mx-overlays.js', 'components/mx-decision-card.js',
  'components/dag-color-picker.js', 'components/dag-canvas-toolbar.js', 'components/dag-node-card.js',
  'components/chat-tabs-render.js', 'components/harness-header.js', 'components/harness-composer.js',
  'components/harness-stream-renderer.js', 'components/harness-side-drawer.js', 'components/llm-switcher-menu.js',
  'components/keys-view-panel.js', 'components/settings-autosave.helper.js', 'components/settings-tabs-core.js', 'components/settings-tabs-extra.js',
  'components/settings-tab-api.js', 'components/workspace-settings-sections.js',
  'components/vault-model-catalog.js', 'components/vault-key-edit-modal.js',
  'components/mcp-registry-panel.js', 'components/mcp-registry-banners.helper.js',
  'components/customizations-tabs.js', 'components/customizations-skills-rules.js',
  'components/plugins-tab.js', 'components/memory-inspector.js',
  'components/finops-charts.js', 'components/finops-tables.js', 'components/provenance-inspector.js',
  'components/swarm-mission-control.js', 'components/swarm-control-panes.js', 'components/inspector-swarm-card.js',
  'components/automation-studio-canvas.js', 'components/automation-studio-inspector.js', 'components/automations-inbox-tab.js',
  'components/launchpad-lists.js', 'components/confirm-modal.js', 'components/workspace-modals.js', 'components/llm-switcher.js',
  'views/settings.view.js', 'views/workspace-settings.view.js', 'views/vault-mcp.view.js',
  'views/finops-hardware.view.js', 'views/provenance-blame.view.js', 'views/swarm-control.view.js',
  'views/automations-studio.view.js', 'views/launchpad.view.js',
  'styleguide.js', 'styleguide.html', 'styles/tokens.css', 'styles/fonts.css', 'styles/icons.css',
  'styles/aliases.css', 'styles/base.css', 'styles/shell.css', 'styles/nav.css', 'styles/styleguide.css',
  'styles/type.css', 'styles/buttons.css', 'styles/forms.css', 'styles/surfaces.css',
  'styles/tables.css', 'styles/overlays.css', 'styles/states.css', 'styles/graph.css', 'styles/chat.css', 'styles/chat-inspector.css',
  'styles/settings.css', 'styles/keys-tools.css', 'styles/usage.css', 'styles/provenance.css',
  'styles/swarm.css', 'styles/studio-home.css',
]);

function walkUiFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkUiFiles(full, out);
    else if (['.css', '.js', '.html'].includes(extname(entry.name))) out.push(full);
  }
  return out;
}

export function runDesignTokenAudit(rootDir: string, strict = false): string[] {
  const uiDir = resolve(rootDir, 'apps', 'desktop', 'src', 'ui');
  const violations: string[] = [];

  for (const t of THEMES) {
    const file = join(uiDir, 'styles', `theme-${t}.css`);
    const css = readFileSync(file, 'utf8');
    for (const tok of REQUIRED_THEME_TOKENS) {
      if (!css.includes(`${tok}:`)) violations.push(`styles/theme-${t}.css: missing required token ${tok}`);
    }
  }

  for (const abs of walkUiFiles(uiDir)) {
    const rel = relative(uiDir, abs).replace(/\\/g, '/');
    if (/^styles\/theme-[a-z]+\.css$/.test(rel) || rel === 'styles/aliases.css') continue;
    const isLegacy = !strict && !EXEMPT_MIGRATED.has(rel) && LEGACY_ALLOW_PREFIXES.some((p) => rel === p || rel.startsWith(p));
    if (isLegacy) continue;
    const text = readFileSync(abs, 'utf8');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const ln = idx + 1;
      if (RAW_COLOR_RE.test(line)) violations.push(`${rel}:${ln}: raw hex/rgb() color outside theme-*.css`);
      if (LEGACY_TOKEN_RE.test(line)) violations.push(`${rel}:${ln}: legacy Warm Obsidian token used outside aliases.css`);
      if (rel.endsWith('.js') && INLINE_STYLE_RE.test(line)) violations.push(`${rel}:${ln}: inline style object with color/size`);
      if (rel.endsWith('.js') && EMOJI_RE.test(line)) violations.push(`${rel}:${ln}: emoji/symbol glyph in UI code`);
    });
  }
  return violations;
}

const isEntry = process.argv[1] ? resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase() : false;
if (isEntry) {
  const strict = process.argv.includes('--strict');
  const errs = runDesignTokenAudit(process.cwd(), strict);
  if (errs.length > 0) {
    for (const e of errs) console.error(`FAIL ${e}`);
    process.exit(1);
  }
  console.log(`PASS: Design tokens & theme completeness verified (${THEMES.length} themes, ${REQUIRED_THEME_TOKENS.length} required tokens).`);
}
