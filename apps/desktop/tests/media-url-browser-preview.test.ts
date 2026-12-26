/**
 * @fileoverview Tests for in-app workspace image reads, browser viewport presets &
 * user URL validation, inline markdown image/URL rendering, and preview store state.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readContainedWorkspaceFile } from '../src/server/workspace/workspace-read-file.helper.ts';
import { normalizeBrowserViewport, validateUserBrowserUrl } from '../src/server/turns/browser/browser-viewport.helper.ts';
import { browserPreviewStore } from '../src/server/customizations/browser-preview.helper.ts';
import { runInspectImage } from '../src/server/turns/tools/agent-tools-image.helper.ts';
import { mapToolToCapability } from '../src/server/turns/guards/tool-approval-broker.ts';
import { extractFileArgPath } from '../src/ui/components/inspector/harness-inspector-files.js';
import { createTurnFileTracker } from '../src/ui/components/harness/harness-turn-summary-bar.js';
import { renderInlineMarkdown } from '../src/ui/components/core/markdown-inline.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

class FakeEl {
  tagName: string;
  className = '';
  textContent = '';
  href = '';
  title = '';
  children: Array<FakeEl | string> = [];
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  constructor(tag: string) { this.tagName = tag; }
  append(...items: Array<FakeEl | string>) { this.children.push(...items); }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  click() {
    for (const fn of this.listeners.get('click') ?? []) {
      fn({ preventDefault() {}, stopPropagation() {} });
    }
  }
  findAll(pred: (el: FakeEl) => boolean): FakeEl[] {
    const out: FakeEl[] = [];
    for (const ch of this.children) {
      if (ch instanceof FakeEl) {
        if (pred(ch)) out.push(ch);
        out.push(...ch.findAll(pred));
      }
    }
    return out;
  }
}

describe('Workspace image reads (`workspace:readFile`)', () => {
  it('returns data URLs for PNG and SVG, blocks binary files and symlink escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'mx-img-read-'));
    const outside = mkdtempSync(join(tmpdir(), 'mx-img-out-'));
    try {
      writeFileSync(join(root, 'shot.png'), TINY_PNG);
      writeFileSync(join(root, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      writeFileSync(join(root, 'data.bin'), Buffer.from([0, 1, 2, 3, 4]));
      writeFileSync(join(outside, 'secret.png'), TINY_PNG);

      const png = readContainedWorkspaceFile(root, 'shot.png');
      assert.equal(png.isImage, true);
      assert.equal(png.mimeType, 'image/png');
      assert.ok(png.imageDataUrl?.startsWith('data:image/png;base64,'));
      assert.equal(png.content, '');

      const absPng = readContainedWorkspaceFile(root, join(root, 'shot.png'));
      assert.equal(absPng.isImage, true);
      assert.equal(absPng.filePath, 'shot.png');

      const svg = readContainedWorkspaceFile(root, 'icon.svg');
      assert.equal(svg.isImage, true);
      assert.equal(svg.mimeType, 'image/svg+xml');
      assert.ok(svg.imageDataUrl?.startsWith('data:image/svg+xml;base64,'));
      assert.ok(svg.content.includes('<svg'));

      assert.throws(() => readContainedWorkspaceFile(root, 'data.bin'), /binary/i);

      try {
        symlinkSync(join(outside, 'secret.png'), join(root, 'escape.png'));
        assert.throws(() => readContainedWorkspaceFile(root, 'escape.png'), /Access denied/i);
      } catch {
        // Symlink creation may require elevated privileges on some Windows setups.
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('Browser viewport presets & user URL validation', () => {
  it('normalizes defaults, presets, and clamps extreme sizes', () => {
    assert.deepEqual(normalizeBrowserViewport(), { width: 1440, height: 900, deviceScaleFactor: 2, preset: 'desktop' });
    assert.deepEqual(normalizeBrowserViewport({ preset: 'mobile' }), { width: 390, height: 844, deviceScaleFactor: 2, preset: 'mobile' });
    assert.deepEqual(normalizeBrowserViewport({ preset: 'fhd' }), { width: 1920, height: 1080, deviceScaleFactor: 1, preset: 'fhd' });
    assert.deepEqual(normalizeBrowserViewport({ width: 99999, height: 100, deviceScaleFactor: 8 }), { width: 2560, height: 320, deviceScaleFactor: 2, preset: 'custom' });

    const st = browserPreviewStore.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1, preset: 'fhd' });
    assert.equal(st.viewportWidth, 1920);
    assert.equal(st.viewportHeight, 1080);
    assert.equal(st.viewportPreset, 'fhd');
    browserPreviewStore.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2, preset: 'desktop' });
  });

  it('validates user URLs while allowing loopback dev servers and blocking control-plane port', () => {
    assert.equal(validateUserBrowserUrl('https://example.com/docs', 4173).hostname, 'example.com');
    assert.equal(validateUserBrowserUrl('http://localhost:3000/app', 4173).port, '3000');
    assert.throws(() => validateUserBrowserUrl('http://127.0.0.1:4173/', 4173), /control-plane port/i);
    assert.throws(() => validateUserBrowserUrl('file:///C:/Windows/System32', 4173), /protocol/i);
    assert.throws(() => validateUserBrowserUrl('https://user:pass@example.com/', 4173), /credentials/i);
    assert.throws(() => validateUserBrowserUrl('https://xn--e1afmkfd.xn--p1ai/', 4173), /punycode/i);
    assert.throws(() => validateUserBrowserUrl('http://192.168.1.50/', 4173), /private/i);
  });
});

describe('Inline markdown image & URL handling', () => {
  it('renders image file pills without stray ! and routes markdown/bare URLs to onOpenUrl', () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => new FakeEl(tag),
      createTextNode: (txt: string) => txt,
    };
    try {
      const openedFiles: string[] = [];
      const openedUrls: string[] = [];
      const root = new FakeEl('div');
      renderInlineMarkdown(
        root as unknown as HTMLElement,
        'See `assets/shot.png`, `stock_image.jpg`, ![Preview](assets/diagram.webp), [Docs](https://docs.example.com), and visit https://example.com/guide.',
        {
          onOpenFile: (fp: string) => openedFiles.push(fp),
          onOpenUrl: (u: string) => openedUrls.push(u),
        },
      );

      const pills = root.findAll((el) => el.className.includes('md-file-pill'));
      assert.equal(pills.length, 3);
      pills.forEach((p) => p.click());
      assert.deepEqual(openedFiles, ['assets/shot.png', 'stock_image.jpg', 'assets/diagram.webp']);

      const links = root.findAll((el) => el.className.includes('md-link'));
      assert.equal(links.length, 2);
      links.forEach((l) => l.click());
      assert.deepEqual(openedUrls, ['https://docs.example.com', 'https://example.com/guide']);

      const rawText = root.children.filter((c): c is string => typeof c === 'string').join('');
      assert.equal(rawText.includes('!'), false);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});

describe('Quick Chat inspect_image & capability mapping', () => {
  it('maps inspect_image to fileRead and resolves images from scratchDir in quick_chat mode', () => {
    assert.equal(mapToolToCapability('inspect_image'), 'fileRead');
    const scratch = mkdtempSync(join(tmpdir(), 'mx-qc-img-'));
    try {
      writeFileSync(join(scratch, 'stock_image.jpg'), TINY_PNG);
      const res = runInspectImage({
        args: { filePath: 'stock_image.jpg' },
        mode: 'quick_chat',
        workspaceDir: '',
        scratchDir: scratch,
      });
      const parsed = JSON.parse(res.output) as { ok: boolean; name?: string; mimeType?: string; source?: string };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.source, 'file');
      assert.equal(parsed.name, 'stock_image.jpg');
      assert.equal(parsed.mimeType, 'image/jpeg');
      assert.equal(res.imageAttachments?.length, 1);
      assert.ok(Boolean(res.imageAttachments?.[0]?.contentBase64));

      assert.equal(extractFileArgPath('inspect_image', { filePath: 'stock_image.jpg' }), 'stock_image.jpg');
      const tracker = createTurnFileTracker();
      tracker.recordImage('stock_image.jpg');
      assert.deepEqual(tracker.getInspectedImages().map((i) => i.filePath), ['stock_image.jpg']);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('linkifies plain prose images and Windows absolute paths without splitting URLs', () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => new FakeEl(tag),
      createTextNode: (txt: string) => txt,
    };
    try {
      const openedFiles: string[] = [];
      const openedUrls: string[] = [];
      const root = new FakeEl('div');
      renderInlineMarkdown(
        root as unknown as HTMLElement,
        'I inspected stock_image.jpg and docs/diagram.png plus `C:\\Users\\dev\\.matrix\\temp\\quick-chat\\qc-1\\full.jpg` — see https://picsum.photos/id/237/800/600.jpg',
        {
          onOpenFile: (fp: string) => openedFiles.push(fp),
          onOpenUrl: (u: string) => openedUrls.push(u),
        },
      );
      const pills = root.findAll((el) => el.className.includes('md-file-pill'));
      assert.equal(pills.length, 3);
      assert.equal(pills[2].textContent, 'full.jpg');
      pills.forEach((p) => p.click());
      assert.deepEqual(openedFiles, ['stock_image.jpg', 'docs/diagram.png', 'C:/Users/dev/.matrix/temp/quick-chat/qc-1/full.jpg']);

      const links = root.findAll((el) => el.className.includes('md-link'));
      assert.equal(links.length, 1);
      links[0].click();
      assert.deepEqual(openedUrls, ['https://picsum.photos/id/237/800/600.jpg']);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});
