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

/** Windows NSIS installer target definition. */
export interface WindowsPackagingTarget {
  /** Target platform packaging entries for Windows. */
  target: Array<{ target: 'nsis'; arch: Array<'x64' | 'arm64'> }>;
  /** Output installer artifact filename template. */
  artifactName: string;
}

/** macOS DMG packaging target and notarization hardening settings. */
export interface MacPackagingTarget {
  /** Target platform packaging entries for macOS. */
  target: Array<{ target: 'dmg'; arch: Array<'x64' | 'arm64'> }>;
  /** Enables Apple Hardened Runtime for Gatekeeper and notarization compliance. */
  hardenedRuntime: true;
  /** Disables legacy pre-notarization Gatekeeper assessment during build. */
  gatekeeperAssess: false;
  /** macOS App Store / Finder application category UTI. */
  category: 'public.app-category.developer-tools';
}

/** Linux AppImage packaging target definition. */
export interface LinuxPackagingTarget {
  /** Target platform packaging entries for Linux. */
  target: Array<{ target: 'AppImage'; arch: Array<'x64' | 'arm64'> }>;
  /** FreeDesktop desktop menu category. */
  category: 'Development';
}

/** Cross-platform Electron Builder packaging configuration for Matrix. */
export interface ElectronBuilderConfig {
  /** Reverse-DNS application identifier. */
  appId: 'ai.matrix.orchestrator';
  /** Human-readable application product name. */
  productName: 'Matrix';
  /** Packages application sources inside an integrity-checked ASAR archive. */
  asar: true;
  /** Native binary paths unpacked outside the ASAR archive for OS loading. */
  asarUnpack: string[];
  /** Glob patterns controlling bundled assets and mandatory secret/DB exclusions. */
  files: string[];
  /** Windows packaging target configuration. */
  win: WindowsPackagingTarget;
  /** macOS packaging target configuration. */
  mac: MacPackagingTarget;
  /** Linux packaging target configuration. */
  linux: LinuxPackagingTarget;
  /** Electron binary fuses enforcing production runtime hardening. */
  fuses: ElectronFusesConfig;
}

const REQUIRED_FILE_EXCLUSIONS: ReadonlyArray<string> = [
  '!**/*.db*',
  '!**/.env*',
  '!**/.matrix/**',
];

const EXPECTED_FUSE_INVARIANTS: ReadonlyArray<
  readonly [keyof ElectronFusesConfig, boolean]
> = [
  ['runAsNode', false],
  ['enableCookieEncryption', true],
  ['enableNodeOptionsEnvironmentVariable', false],
  ['enableNodeCliInspectArguments', false],
  ['onlyLoadAppFromAsar', true],
  ['grantFileProtocolExtraPrivileges', false],
  ['enableEmbeddedAsarIntegrityValidation', true],
];

/**
 * Builds the default hardened cross-platform Electron Builder configuration
 * for Matrix across Windows (`nsis`), macOS (`dmg`), and Linux (`AppImage`).
 *
 * @returns Immutable-ready Electron Builder configuration object.
 */
export function buildElectronPackagingConfig(): ElectronBuilderConfig {
  return {
    appId: 'ai.matrix.orchestrator',
    productName: 'Matrix',
    asar: true,
    asarUnpack: ['**/node_modules/node-pty/build/Release/**'],
    files: [
      'dist/**',
      'package.json',
      '!**/*.db*',
      '!**/.env*',
      '!**/.matrix/**',
      '!**/tests/**',
    ],
    win: {
      target: [{ target: 'nsis', arch: ['x64', 'arm64'] }],
      artifactName: '${productName}-${version}-win-${arch}.${ext}',
    },
    mac: {
      target: [{ target: 'dmg', arch: ['x64', 'arm64'] }],
      hardenedRuntime: true,
      gatekeeperAssess: false,
      category: 'public.app-category.developer-tools',
    },
    linux: {
      target: [{ target: 'AppImage', arch: ['x64', 'arm64'] }],
      category: 'Development',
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

/**
 * Audits an Electron Builder configuration against Matrix security invariants:
 * ASAR packaging, all six Electron Fuses, macOS Hardened Runtime, and
 * exclusions preventing local databases, `.env` secrets, and `.matrix` state
 * from leaking into distributed installers.
 *
 * @param config Packaging configuration to audit.
 * @returns Validation summary indicating pass/fail and any security violations.
 */
export function validatePackagingSecurity(
  config: ElectronBuilderConfig,
): { valid: boolean; violations: string[] } {
  const violations: string[] = [];

  if (config.asar !== true) {
    violations.push('asar packaging must be enabled (asar === true)');
  }

  const fuses = config.fuses;
  for (const [fuseName, expectedValue] of EXPECTED_FUSE_INVARIANTS) {
    if (!fuses || fuses[fuseName] !== expectedValue) {
      violations.push(
        `Electron fuse "${fuseName}" must be ${String(expectedValue)}`,
      );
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

  return {
    valid: violations.length === 0,
    violations,
  };
}
