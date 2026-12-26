/**
 * @fileoverview Stages a pinned, SHA256-verified Node 24 LTS runtime binary into
 * `resources/runtime/<os>-<arch>/` for Electron Builder `extraResources` (Option B).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PINNED_NODE_VERSION = '24.13.1';
const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export type StageOs = 'win' | 'mac' | 'linux';
export type StageArch = 'x64' | 'arm64';

export interface RuntimeMetadata {
  version: string;
  os: StageOs;
  arch: StageArch;
  binaryName: string;
  sha256: string;
  source: 'local' | 'nodejs.org';
  stagedAt: string;
}

export function normalizeStageOs(raw: string): StageOs {
  const v = raw.trim().toLowerCase();
  if (v === 'win' || v === 'win32' || v === 'windows') return 'win';
  if (v === 'mac' || v === 'darwin' || v === 'macos') return 'mac';
  if (v === 'linux') return 'linux';
  throw new Error(`Unsupported target platform "${raw}". Use win, mac, or linux.`);
}

export function normalizeStageArch(raw: string): StageArch {
  const v = raw.trim().toLowerCase();
  if (v === 'x64' || v === 'amd64') return 'x64';
  if (v === 'arm64' || v === 'aarch64') return 'arm64';
  throw new Error(`Unsupported target arch "${raw}". Use x64 or arm64.`);
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function archiveNameFor(os: StageOs, arch: StageArch, version: string): { archive: string; folder: string; binary: string } {
  const distOs = os === 'mac' ? 'darwin' : os;
  const folder = `node-v${version}-${distOs}-${arch}`;
  const ext = os === 'win' ? 'zip' : 'tar.xz';
  return { archive: `${folder}.${ext}`, folder, binary: os === 'win' ? 'node.exe' : 'node' };
}

function isAlreadyStaged(targetDir: string, metaPath: string, binaryPath: string, version: string): boolean {
  if (!existsSync(metaPath) || !existsSync(binaryPath)) return false;
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<RuntimeMetadata>;
    return meta.version === version && meta.sha256 === sha256File(binaryPath);
  } catch {
    return false;
  }
}

async function fetchBuffer(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function extractArchive(archivePath: string, extractDir: string, os: StageOs): void {
  mkdirSync(extractDir, { recursive: true });
  if (os === 'win') {
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
    ], { stdio: 'inherit', windowsHide: true });
  } else {
    execFileSync('tar', ['-xf', archivePath, '-C', extractDir], { stdio: 'inherit' });
  }
}

export async function stageNodeRuntime(opts: {
  os?: string;
  arch?: string;
  version?: string;
  fromLocal?: boolean;
  rootDir?: string;
} = {}): Promise<RuntimeMetadata> {
  const version = opts.version ?? PINNED_NODE_VERSION;
  const os = normalizeStageOs(opts.os ?? process.platform);
  const arch = normalizeStageArch(opts.arch ?? process.arch);
  const rootDir = resolve(opts.rootDir ?? ROOT_DIR);
  const targetDir = join(rootDir, 'resources', 'runtime', `${os}-${arch}`);
  const binaryName = os === 'win' ? 'node.exe' : 'node';
  const binaryPath = join(targetDir, binaryName);
  const metaPath = join(targetDir, 'runtime.json');

  mkdirSync(targetDir, { recursive: true });
  if (isAlreadyStaged(targetDir, metaPath, binaryPath, version)) {
    return JSON.parse(readFileSync(metaPath, 'utf8')) as RuntimeMetadata;
  }

  if (opts.fromLocal) {
    const hostOs = normalizeStageOs(process.platform);
    const hostArch = normalizeStageArch(process.arch);
    const hostVer = process.version.replace(/^v/, '');
    if (hostOs !== os || hostArch !== arch || hostVer !== version) {
      throw new Error(`--from-local requires host ${os}-${arch} Node v${version} (found ${hostOs}-${hostArch} Node v${hostVer})`);
    }
    copyFileSync(process.execPath, binaryPath);
    if (os !== 'win') chmodSync(binaryPath, 0o755);
    const meta: RuntimeMetadata = {
      version, os, arch, binaryName, sha256: sha256File(binaryPath), source: 'local', stagedAt: new Date().toISOString(),
    };
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    return meta;
  }

  const { archive, folder, binary } = archiveNameFor(os, arch, version);
  const baseUrl = `https://nodejs.org/dist/v${version}`;
  const sumsText = (await fetchBuffer(`${baseUrl}/SHASUMS256.txt`)).toString('utf8');
  const expectedLine = sumsText.split(/\r?\n/).find((l) => l.trim().endsWith(` ${archive}`));
  if (!expectedLine) throw new Error(`Could not find SHA256 for ${archive} in SHASUMS256.txt`);
  const expectedSha = expectedLine.trim().split(/\s+/)[0]!;

  const tmpDir = mkdtempSync(join(tmpdir(), 'matrix-node-stage-'));
  try {
    const archivePath = join(tmpDir, archive);
    const data = await fetchBuffer(`${baseUrl}/${archive}`);
    const actualSha = createHash('sha256').update(data).digest('hex');
    if (actualSha !== expectedSha) {
      throw new Error(`SHA256 mismatch for ${archive}: expected ${expectedSha}, got ${actualSha}`);
    }
    writeFileSync(archivePath, data);
    const extractDir = join(tmpDir, 'out');
    extractArchive(archivePath, extractDir, os);
    const srcBin = os === 'win' ? join(extractDir, folder, binary) : join(extractDir, folder, 'bin', binary);
    const srcLicense = join(extractDir, folder, 'LICENSE');
    if (!existsSync(srcBin)) throw new Error(`Extracted Node binary not found at ${srcBin}`);
    copyFileSync(srcBin, binaryPath);
    if (existsSync(srcLicense)) copyFileSync(srcLicense, join(targetDir, 'LICENSE'));
    if (os !== 'win') chmodSync(binaryPath, 0o755);

    const meta: RuntimeMetadata = {
      version, os, arch, binaryName, sha256: sha256File(binaryPath), source: 'nodejs.org', stagedAt: new Date().toISOString(),
    };
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    return meta;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseFlags(argv: string[]): { os?: string; arch?: string; fromLocal: boolean } {
  let os: string | undefined;
  let arch: string | undefined;
  let fromLocal = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--from-local') fromLocal = true;
    else if (a === '--platform' && argv[i + 1]) os = argv[++i];
    else if (a === '--arch' && argv[i + 1]) arch = argv[++i];
  }
  return { os, arch, fromLocal };
}

const isEntrypoint = process.argv[1] ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href : false;
if (isEntrypoint) {
  const flags = parseFlags(process.argv.slice(2));
  stageNodeRuntime(flags).then((meta) => {
    console.log(`Staged Node v${meta.version} (${meta.os}-${meta.arch}) sha256=${meta.sha256.slice(0, 12)}... source=${meta.source}`);
  }).catch((err) => {
    console.error('[stage-node-runtime] Failed:', err);
    process.exit(1);
  });
}
