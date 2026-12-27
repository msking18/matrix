/**
 * @fileoverview Cross-platform Electron Builder packaging configuration and
 * Electron Fuses security invariant validator for Matrix (`apps/desktop`).
 */

/** Hardened Electron Fuses configuration preventing runtime code injection. */
export interface ElectronFusesConfig {
  /** Disables `ELECTRON_RUN_AS_NODE` to prevent running the binary as plain Node. */
  runAsNode: false;
  /** Encrypts Chromium cookies on disk using the OS keychain/DPAPI. */
  enableCookieEncryption: true;
  /** Blocks `NODE_OPTIONS` environment variable injection in packaged builds. */
  enableNodeOptionsEnvironmentVariable: false;
  /** Disables `--inspect` and `--inspect-brk` CLI debugging flags in production. */
  enableNodeCliInspectArguments: false;
  /** Requires Electron to load application code strictly from `app.asar`. */
  onlyLoadAppFromAsar: true;
  /** Revokes extra privileges on the `file://` protocol scheme. */
  grantFileProtocolExtraPrivileges: false;
  /** Validates ASAR integrity header at runtime against tampered bundles. */
  enableEmbeddedAsarIntegrityValidation: true;
}

/** Extra resource copy mapping copied outside `app.asar` into `resources/`. */
export interface ExtraResourceEntry {
  from: string;
  to: string;
}

/** Windows NSIS installer target definition. */
export interface WindowsPackagingTarget {
  target: Array<{ target: 'nsis'; arch: Array<'x64' | 'arm64'> }>;
  artifactName: string;
  icon: string;
}

/** macOS DMG packaging target and notarization hardening settings. */
export interface MacPackagingTarget {
  target: Array<{ target: 'dmg'; arch: Array<'x64' | 'arm64'> }>;
  hardenedRuntime: true;
  gatekeeperAssess: false;
  category: 'public.app-category.developer-tools';
  icon: string;
}

/** Linux AppImage packaging target definition. */
export interface LinuxPackagingTarget {
  target: Array<{ target: 'AppImage'; arch: Array<'x64' | 'arm64'> }>;
  category: 'Development';
  icon: string;
}

/** Cross-platform Electron Builder packaging configuration for Matrix. */
export interface ElectronBuilderConfig {
  appId: 'matrix.agent.harness';
  productName: 'Matrix';
  directories: { output: string; buildResources: string };
  afterPack: string;
  asar: true;
  asarUnpack: string[];
  files: string[];
  extraResources: ExtraResourceEntry[];
  win: WindowsPackagingTarget;
  mac: MacPackagingTarget;
  linux: LinuxPackagingTarget;
  toolsets: { appimage: '1.0.3' };
  fuses: ElectronFusesConfig;
}

const REQUIRED_FILE_EXCLUSIONS: ReadonlyArray<string> = [
  '!**/*.db*',
  '!**/.env*',
  '!**/.matrix/**',
];

const EXPECTED_FUSE_INVARIANTS: ReadonlyArray<readonly [keyof ElectronFusesConfig, boolean]> = [
  ['runAsNode', false],
  ['enableCookieEncryption', true],
  ['enableNodeOptionsEnvironmentVariable', false],
  ['enableNodeCliInspectArguments', false],
  ['onlyLoadAppFromAsar', true],
  ['grantFileProtocolExtraPrivileges', false],
  ['enableEmbeddedAsarIntegrityValidation', true],
];

/** Builds the default hardened cross-platform Electron Builder configuration (Option B). */
export function buildElectronPackagingConfig(): ElectronBuilderConfig {
  return {
    appId: 'matrix.agent.harness',
    productName: 'Matrix',
    directories: { output: 'release', buildResources: 'resources' },
    afterPack: 'scripts/after-pack-fuses.mjs',
    asar: true,
    asarUnpack: [],
    files: [
      'dist/electron/**',
      'package.json',
      '!**/*.db*',
      '!**/.env*',
      '!**/.matrix/**',
      '!**/tests/**',
    ],
    extraResources: [
      { from: 'dist/daemon', to: 'app/daemon' },
      { from: 'dist/ui', to: 'app/ui' },
      { from: 'dist/cli', to: 'app/cli' },
      { from: 'resources/runtime/${os}-${arch}', to: 'runtime' },
      { from: 'resources/icon.png', to: 'icons/icon.png' },
      { from: 'resources/icon.ico', to: 'icons/icon.ico' },
      { from: 'resources/tray-icon.png', to: 'icons/tray-icon.png' },
    ],
    win: {
      target: [{ target: 'nsis', arch: ['x64', 'arm64'] }],
      artifactName: '${productName}-${version}-win-${arch}.${ext}',
      icon: 'resources/icon.ico',
    },
    mac: {
      target: [{ target: 'dmg', arch: ['x64', 'arm64'] }],
      hardenedRuntime: true,
      gatekeeperAssess: false,
      category: 'public.app-category.developer-tools',
      icon: 'resources/icon.icns',
    },
    linux: {
      target: [{ target: 'AppImage', arch: ['x64', 'arm64'] }],
      category: 'Development',
      icon: 'resources/icon.png',
    },
    toolsets: {
      appimage: '1.0.3',
    },
    fuses: {
      runAsNode: false,
      enableCookieEncryption: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
      grantFileProtocolExtraPrivileges: false,
      enableEmbeddedAsarIntegrityValidation: true,
    },
  };
}

/** Audits an Electron Builder configuration against Matrix security invariants. */
export function validatePackagingSecurity(
  config: ElectronBuilderConfig,
): { valid: boolean; violations: string[] } {
  const violations: string[] = [];

  if (config.asar !== true) {
    violations.push('asar packaging must be enabled (asar === true)');
  }
  if (!config.afterPack || !config.afterPack.trim()) {
    violations.push('afterPack fuses hook must be configured');
  }
  if (Array.isArray(config.asarUnpack) && config.asarUnpack.some((p) => p.includes('node-pty'))) {
    violations.push('asarUnpack must not contain stale node-pty rule');
  }

  const fuses = config.fuses;
  for (const [fuseName, expectedValue] of EXPECTED_FUSE_INVARIANTS) {
    if (!fuses || fuses[fuseName] !== expectedValue) {
      violations.push(`Electron fuse "${fuseName}" must be ${String(expectedValue)}`);
    }
  }

  if (!config.mac || config.mac.hardenedRuntime !== true) {
    violations.push('mac.hardenedRuntime must be true');
  }

  const filePatterns = Array.isArray(config.files) ? config.files : [];
  for (const exclusion of REQUIRED_FILE_EXCLUSIONS) {
    if (!filePatterns.includes(exclusion)) {
      violations.push(`files must exclude "${exclusion}"`);
    }
  }

  return { valid: violations.length === 0, violations };
}
