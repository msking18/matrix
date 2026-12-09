/** @fileoverview Thin compatibility wrapper routing legacy `workspace-settings` to merged Settings (`This project` / `Project Permissions`). */
import { mountSettingsView } from './settings.view.js';

/** Mounts Workspace Settings inside the merged Settings view. */
export async function mountWorkspaceSettingsView(container, ctx) {
  await mountSettingsView(container, ctx, {
    initialScope: 'project',
    initialTab: 'workspace-policy',
  });
}
