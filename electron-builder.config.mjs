/**
 * @fileoverview Root Electron Builder configuration consumed by `electron-builder` CLI.
 * Mirrors `apps/desktop/src/packaging/electron-builder.config.ts` without non-schema metadata.
 */
import { buildElectronPackagingConfig } from './apps/desktop/src/packaging/electron-builder.config.ts';

const { fuses: _fuses, ...builderConfig } = buildElectronPackagingConfig();

export default { ...builderConfig, publish: null };
