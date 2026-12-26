/**
 * @fileoverview Electron Builder `afterPack` hook applying all 7 hardened
 * Electron Fuses to the packaged binary via `@electron/fuses`.
 */
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';
import { join } from 'node:path';

/** Canonical hardened fuse settings applied to every packaged Matrix build. */
export const MATRIX_FUSE_CONFIG = Object.freeze({
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
});

/** Resolves the packed Electron executable path for the target OS. */
export function resolveElectronBinaryPath(context) {
  const { appOutDir, packager, electronPlatformName } = context;
  const productFilename = packager?.appInfo?.productFilename ?? 'Matrix';
  if (electronPlatformName === 'darwin') {
    return join(appOutDir, `${productFilename}.app`, 'Contents', 'MacOS', productFilename);
  }
  if (electronPlatformName === 'win32') {
    return join(appOutDir, `${productFilename}.exe`);
  }
  return join(appOutDir, productFilename.toLowerCase());
}

/** Electron Builder `afterPack` hook flipping all 7 hardened fuses. */
export default async function afterPack(context) {
  const binaryPath = resolveElectronBinaryPath(context);
  await flipFuses(binaryPath, { ...MATRIX_FUSE_CONFIG });
}
