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
  'components/core/icon.js', 'components/core/dom.js', 'components/core/provider.js', 'components/core/state-registry.js',
  'components/shell/command-palette.js', 'components/shell/window-controls.js',
  'components/shell/project-bar.js', 'components/shell/sidebar-background-tasks.js', 'components/shell/shell-bootstrap.js',
  'components/core/mx-primitives.js', 'components/core/mx-overlays.js', 'components/core/mx-decision-card.js',
  'components/dag/dag-color-picker.js', 'components/dag/dag-canvas-toolbar.js', 'components/dag/dag-node-card.js',
  'components/shell/chat-tabs-render.js', 'components/harness/harness-header.js', 'components/harness/harness-composer.js',
  'components/harness/harness-stream-renderer.js', 'components/inspector/harness-side-drawer.js', 'components/llm/llm-switcher-menu.js',
  'components/vault/keys-view-panel.js', 'components/settings/settings-autosave.helper.js', 'components/settings/settings-tabs-core.js', 'components/settings/settings-tabs-extra.js',
  'components/settings/settings-tab-api.js', 'components/settings/workspace-settings-sections.js',
  'components/vault/vault-model-catalog.js', 'components/vault/vault-key-edit-modal.js',
  'components/vault/mcp-registry-panel.js', 'components/vault/mcp-registry-banners.helper.js',
  'components/vault/customizations-tabs.js', 'components/vault/customizations-skills-rules.js',
  'components/vault/plugins-tab.js', 'components/vault/memory-inspector.js',
  'components/finops/finops-charts.js', 'components/finops/finops-tables.js', 'components/provenance/provenance-inspector.js',
  'components/swarm/swarm-mission-control.js', 'components/swarm/swarm-control-panes.js', 'components/inspector/inspector-swarm-card.js',
  'components/automations/automation-studio-canvas.js', 'components/automations/automation-studio-inspector.js', 'components/automations/automations-inbox-tab.js',
  'components/shell/launchpad-lists.js', 'components/modals/confirm-modal.js', 'components/modals/workspace-modals.js', 'components/llm/llm-switcher.js',
  'views/settings.view.js', 'views/workspace-settings.view.js', 'views/vault-mcp.view.js',
  'views/finops-hardware.view.js', 'views/provenance-blame.view.js', 'views/swarm-control.view.js',
  'views/automations-studio.view.js', 'views/launchpad.view.js',
  'styleguide.js', 'styleguide.html', 'styles/foundation/tokens.css', 'styles/foundation/fonts.css', 'styles/foundation/icons.css',
  'styles/aliases.css', 'styles/foundation/base.css', 'styles/foundation/shell.css', 'styles/foundation/nav.css', 'styles/views/styleguide.css',
  'styles/foundation/type.css', 'styles/foundation/buttons.css', 'styles/foundation/forms.css', 'styles/foundation/surfaces.css',
  'styles/foundation/tables.css', 'styles/foundation/overlays.css', 'styles/foundation/states.css', 'styles/views/graph.css', 'styles/harness/chat.css', 'styles/harness/chat-inspector.css',
  'styles/views/settings.css', 'styles/views/keys-tools.css', 'styles/views/usage.css', 'styles/views/provenance.css',
  'styles/views/swarm.css', 'styles/views/studio-home.css',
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
    const file = join(uiDir, 'styles', 'themes', `theme-${t}.css`);
    const css = readFileSync(file, 'utf8');
    for (const tok of REQUIRED_THEME_TOKENS) {
      if (!css.includes(`${tok}:`)) violations.push(`styles/theme-${t}.css: missing required token ${tok}`);
    }
  }

  for (const abs of walkUiFiles(uiDir)) {
    const rel = relative(uiDir, abs).replace(/\\/g, '/');
    if (/^styles\/themes\/theme-[a-z]+\.css$/.test(rel) || rel === 'styles/aliases.css') continue;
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
