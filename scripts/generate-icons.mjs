/**
 * @fileoverview Hybrid Matrix icon pipeline: uses Nano Banana `resources/icon-master.png`
 * (or `--from-raw <jpg/png>` with transparent squircle masking) for 48–1024px OS icons,
 * and optically tuned vector `matrix-mark.svg` for crisp 16/32px tray & taskbar slots.
 */
import { app, BrowserWindow } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SVG_PATH = join(ROOT_DIR, 'apps', 'desktop', 'src', 'ui', 'assets', 'matrix-mark.svg');
const OUT_DIR = join(ROOT_DIR, 'resources');
const MASTER_PATH = join(OUT_DIR, 'icon-master.png');
const STANDARD_SIZES = [48, 64, 128, 256, 512, 1024];
const SMALL_SIZES = [16, 32];
const MAC_SIZES = [
  { type: 'ic07', size: 128 }, { type: 'ic08', size: 256 },
  { type: 'ic09', size: 512 }, { type: 'ic10', size: 1024 },
];

function getFromRawArg(argv) {
  const idx = argv.indexOf('--from-raw');
  return idx >= 0 && argv[idx + 1] ? resolve(argv[idx + 1]) : null;
}

function fileToDataUrl(filePath) {
  const ext = extname(filePath).toLowerCase();
  const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.png' ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${readFileSync(filePath).toString('base64')}`;
}

function buildOpticalSmallSvg(svgText) {
  return svgText
    .replace('<rect x="2" y="2" width="124" height="124" rx="28" fill="url(#mx-bg)"/>', '<rect x="0" y="0" width="128" height="128" rx="28" fill="url(#mx-bg)"/>')
    .replace(/<rect x="2\.75"[^>]*\/>/, '')
    .replace('stroke-width="6.5"', 'stroke-width="8"')
    .replace('stroke-width="9.5"', 'stroke-width="11"');
}

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach(({ size, png }, i) => {
    const b = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, b); dir.writeUInt8(size >= 256 ? 0 : size, b + 1);
    dir.writeUInt16LE(1, b + 4); dir.writeUInt16LE(32, b + 6);
    dir.writeUInt32LE(png.length, b + 8); dir.writeUInt32LE(offset, b + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

function encodeIcns(chunks) {
  const parts = chunks.map(({ type, png }) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, 4, 'ascii'); h.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([h, png]);
  });
  const top = Buffer.alloc(8);
  top.write('icns', 0, 4, 'ascii'); top.writeUInt32BE(8 + parts.reduce((s, p) => s + p.length, 0), 4);
  return Buffer.concat([top, ...parts]);
}

function buildBrowserScript({ rawUrl, masterUrl, smallUrl }) {
  return `(async () => {
    const loadImg = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
    const makeCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
    const roundRectPath = (ctx, x, y, w, h, r) => {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    };
    const drawHQ = (src, targetSize) => {
      let cur = src, curW = src.width;
      while (curW / 2 >= targetSize) {
        curW = Math.max(targetSize, Math.floor(curW / 2));
        const step = makeCanvas(curW, curW), sctx = step.getContext('2d');
        sctx.imageSmoothingEnabled = true; sctx.imageSmoothingQuality = 'high';
        sctx.drawImage(cur, 0, 0, curW, curW); cur = step;
      }
      const out = makeCanvas(targetSize, targetSize), octx = out.getContext('2d');
      octx.imageSmoothingEnabled = true; octx.imageSmoothingQuality = 'high';
      octx.drawImage(cur, 0, 0, targetSize, targetSize);
      return out.toDataURL('image/png').split(',')[1];
    };

    let masterStd = makeCanvas(1024, 1024);
    let cornerAlpha = null;
    if (${JSON.stringify(Boolean(rawUrl))}) {
      const rawImg = await loadImg(${JSON.stringify(rawUrl ?? '')});
      const probe = makeCanvas(rawImg.width, rawImg.height);
      const pctx = probe.getContext('2d');
      pctx.drawImage(rawImg, 0, 0);
      const W = rawImg.width, H = rawImg.height;
      const d = pctx.getImageData(0, 0, W, H).data;
      const lum = (x, y) => { const idx = (y * W + x) * 4; return Math.max(d[idx], d[idx + 1], d[idx + 2]); };
      const thr = 22, midX = Math.floor(W / 2), midY = Math.floor(H / 2);
      let left = 0, right = W - 1, top = 0, bottom = H - 1;
      while (left < midX && lum(left, midY) <= thr) left++;
      while (right > midX && lum(right, midY) <= thr) right--;
      while (top < midY && lum(midX, top) <= thr) top++;
      while (bottom > midY && lum(midX, bottom) <= thr) bottom--;
      const tw = right - left + 1, th = bottom - top + 1;
      let diag = 0;
      const maxD = Math.floor(Math.min(tw, th) * 0.45);
      while (diag < maxD && lum(left + diag, top + diag) <= thr) diag++;
      const rRaw = Math.round((diag * Math.SQRT2) / (Math.SQRT2 - 1));
      const r = Math.max(Math.round(tw * 0.21), Math.min(Math.round(tw * 0.24), rRaw));
      const insetPx = 1.5;
      const outMargin = 16, outSize = 1024 - outMargin * 2;
      const outR = (r / tw) * outSize;
      const mctx = masterStd.getContext('2d');
      mctx.clearRect(0, 0, 1024, 1024);
      mctx.save();
      roundRectPath(mctx, outMargin, outMargin, outSize, outSize, outR);
      mctx.clip();
      mctx.imageSmoothingEnabled = true; mctx.imageSmoothingQuality = 'high';
      mctx.drawImage(rawImg, left + insetPx, top + insetPx, tw - insetPx * 2, th - insetPx * 2, outMargin, outMargin, outSize, outSize);
      mctx.restore();
      cornerAlpha = mctx.getImageData(0, 0, 1, 1).data[3];
    } else {
      const mImg = await loadImg(${JSON.stringify(masterUrl)});
      const mctx = masterStd.getContext('2d');
      mctx.imageSmoothingEnabled = true; mctx.imageSmoothingQuality = 'high';
      mctx.drawImage(mImg, 0, 0, 1024, 1024);
      cornerAlpha = mctx.getImageData(0, 0, 1, 1).data[3];
    }

    const smallImg = await loadImg(${JSON.stringify(smallUrl)});
    const masterSmall = makeCanvas(512, 512), smctx = masterSmall.getContext('2d');
    smctx.imageSmoothingEnabled = true; smctx.imageSmoothingQuality = 'high';
    smctx.drawImage(smallImg, 0, 0, 512, 512);

    const masterMac = makeCanvas(1024, 1024), macCtx = masterMac.getContext('2d');
    macCtx.imageSmoothingEnabled = true; macCtx.imageSmoothingQuality = 'high';
    const inset = Math.round(1024 * 0.824), off = Math.round((1024 - inset) / 2);
    macCtx.save();
    macCtx.shadowColor = 'rgba(0, 0, 0, 0.35)'; macCtx.shadowBlur = 28; macCtx.shadowOffsetY = 12;
    macCtx.drawImage(masterStd, off, off, inset, inset);
    macCtx.restore();

    const standard = {};
    for (const s of ${JSON.stringify(STANDARD_SIZES)}) standard[s] = drawHQ(masterStd, s);
    const small = {};
    for (const s of ${JSON.stringify(SMALL_SIZES)}) small[s] = drawHQ(masterSmall, s);
    const mac = {};
    for (const s of ${JSON.stringify(MAC_SIZES.map((m) => m.size))}) mac[s] = drawHQ(masterMac, s);
    return { cornerAlpha, masterB64: masterStd.toDataURL('image/png').split(',')[1], standard, small, mac };
  })()`;
}

app.whenReady().then(async () => {
  const fromRaw = getFromRawArg(process.argv);
  const svgText = readFileSync(SVG_PATH, 'utf8');
  const smallUrl = `data:image/svg+xml;base64,${Buffer.from(buildOpticalSmallSvg(svgText), 'utf8').toString('base64')}`;
  const rawUrl = fromRaw ? fileToDataUrl(fromRaw) : null;
  const masterUrl = existsSync(MASTER_PATH) ? fileToDataUrl(MASTER_PATH) : fileToDataUrl(SVG_PATH);

  const win = new BrowserWindow({
    width: 1024, height: 1024, show: false,
    webPreferences: { offscreen: true, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  let payload;
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent('<!doctype html><html><body style="margin:0;background:transparent"></body></html>')}`);
    payload = await win.webContents.executeJavaScript(buildBrowserScript({ rawUrl, masterUrl, smallUrl }));
  } finally {
    win.destroy();
  }

  mkdirSync(OUT_DIR, { recursive: true });
  if (fromRaw) writeFileSync(MASTER_PATH, Buffer.from(payload.masterB64, 'base64'));
  writeFileSync(join(OUT_DIR, 'icon.png'), Buffer.from(payload.standard[512], 'base64'));
  writeFileSync(join(OUT_DIR, 'tray-icon.png'), Buffer.from(payload.small[32], 'base64'));
  writeFileSync(join(OUT_DIR, 'icon.ico'), encodeIco([
    { size: 16, png: Buffer.from(payload.small[16], 'base64') },
    { size: 32, png: Buffer.from(payload.small[32], 'base64') },
    { size: 48, png: Buffer.from(payload.standard[48], 'base64') },
    { size: 64, png: Buffer.from(payload.standard[64], 'base64') },
    { size: 128, png: Buffer.from(payload.standard[128], 'base64') },
    { size: 256, png: Buffer.from(payload.standard[256], 'base64') },
  ]));
  writeFileSync(join(OUT_DIR, 'icon.icns'), encodeIcns(MAC_SIZES.map(({ type, size }) => ({ type, png: Buffer.from(payload.mac[size], 'base64') }))));
  console.log(`Generated hybrid Matrix icons in ${OUT_DIR} (cornerAlpha=${payload.cornerAlpha}, master=${fromRaw ? 'updated' : existsSync(MASTER_PATH) ? 'icon-master.png' : 'svg'})`);
  app.quit();
}).catch((err) => {
  console.error('[generate-icons] Failed:', err);
  app.exit(1);
});
