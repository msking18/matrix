/**
 * @fileoverview SQLite persistence (`user_settings` in `~/.matrix/global.db`) and
 * re-exported Matrix user preferences schema, defaults, clone, and patch-merge helpers.
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  applySettingsPatch, cloneMatrixSettings, DEFAULT_MATRIX_SETTINGS,
  type AgentRoleRouting, type LocalRuntimeUrls, type MatrixSettings,
  type MatrixSettingsPatch, type OrchestrationSettings, type RoleModelConfig,
} from './matrix-settings.helper.ts';

export { applySettingsPatch, cloneMatrixSettings, DEFAULT_MATRIX_SETTINGS };
export type {
  AgentRoleRouting, LocalRuntimeUrls, MatrixSettings,
  MatrixSettingsPatch, OrchestrationSettings, RoleModelConfig,
};

const USER_SETTINGS_DDL = `CREATE TABLE IF NOT EXISTS user_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);`;

/** SQLite persistence store for global Matrix user preferences in `~/.matrix/global.db`. */
export class GlobalSettingsStore {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync) { this.#db = db; this.#db.exec(USER_SETTINGS_DDL); }

  /** Loads global user preferences merged onto `DEFAULT_MATRIX_SETTINGS`. */
  getGlobalSettings(): MatrixSettings {
    const row = this.#db.prepare('SELECT value_json FROM user_settings WHERE key = ?').get('global') as { value_json?: string } | undefined;
    if (!row?.value_json) return cloneMatrixSettings(DEFAULT_MATRIX_SETTINGS);
    try { return applySettingsPatch(DEFAULT_MATRIX_SETTINGS, JSON.parse(row.value_json) as Record<string, unknown>, false); }
    catch { return cloneMatrixSettings(DEFAULT_MATRIX_SETTINGS); }
  }

  /** Validates, merges, persists, and returns updated global user preferences. */
  updateGlobalSettings(patch: MatrixSettingsPatch): MatrixSettings {
    const merged = applySettingsPatch(this.getGlobalSettings(), patch as Record<string, unknown>, true);
    this.#db.prepare(`INSERT INTO user_settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`).run('global', JSON.stringify(merged), new Date().toISOString());
    return cloneMatrixSettings(merged);
  }
}
