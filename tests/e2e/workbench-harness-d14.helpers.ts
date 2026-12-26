/**
 * @fileoverview Fixture builders, HTTP/IPC clients, SSE stream reader, and `.ag-memory-mcp` v3.2.0
 * SQLite seeders for `workbench-harness-d14.e2e.test.ts`.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SseFrame {
  event: string;
  id?: string;
  data: Record<string, unknown>;
}

export const D14_NEW_UI_ASSETS: ReadonlyArray<{ path: string; mime: string }> = [
  { path: '/styles/harness/harness.css', mime: 'text/css' },
  { path: '/components/modals/folder-picker-modal.js', mime: 'application/javascript' },
  { path: '/components/shell/launchpad-lists.js', mime: 'application/javascript' },
  { path: '/components/modals/promote-project-modal.js', mime: 'application/javascript' },
  { path: '/components/dag/dag-layout-engine.js', mime: 'application/javascript' },
  { path: '/components/dag/dag-canvas-interactions.js', mime: 'application/javascript' },
  { path: '/components/dag/dag-canvas-toolbar.js', mime: 'application/javascript' },
  { path: '/components/dag/dag-node-card.js', mime: 'application/javascript' },
  { path: '/components/automations/automations-modal.js', mime: 'application/javascript' },
  { path: '/components/harness/harness-header.js', mime: 'application/javascript' },
  { path: '/components/inspector/harness-side-drawer.js', mime: 'application/javascript' },
  { path: '/components/harness/harness-stream-renderer.js', mime: 'application/javascript' },
  { path: '/components/harness/harness-composer.js', mime: 'application/javascript' },
  { path: '/views/node-harness.view.js', mime: 'application/javascript' },
  { path: '/components/vault/mcp-skill-modals.js', mime: 'application/javascript' },
  { path: '/components/vault/memory-inspector.js', mime: 'application/javascript' },
];

type IpcEnvelope<T> = { ok: boolean; result?: T; error?: string };

const TOKENS_BY_URL = new Map<string, string>();

/** Registers the server's Bearer session token for subsequent test HTTP/SSE calls. */
export function bindServerAuth(baseUrl: string, server: { getAuthToken(): string }): string {
  TOKENS_BY_URL.set(baseUrl, server.getAuthToken());
  return baseUrl;
}

/** Sends a raw `POST /api/ipc` call to the loopback control-plane server. */
export async function postIpc<T>(
  baseUrl: string,
  channel: string,
  payload?: unknown,
  origin = baseUrl,
): Promise<{ status: number; raw: string; body: IpcEnvelope<T> }> {
  const token = TOKENS_BY_URL.get(baseUrl);
  const res = await fetch(`${baseUrl}/api/ipc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ channel, payload }),
  });
  const raw = await res.text();
  return { status: res.status, raw, body: JSON.parse(raw) as IpcEnvelope<T> };
}

/** Sends a `POST /api/ipc` call and asserts HTTP 200 with `{ ok: true }`. */
export async function ipcOk<T>(baseUrl: string, channel: string, payload?: unknown): Promise<{ raw: string; result: T }> {
  const res = await postIpc<T>(baseUrl, channel, payload);
  assert.equal(res.status, 200, `Expected 200 for ${channel}: ${res.raw}`);
  assert.equal(res.body.ok, true, `Expected ok=true for ${channel}: ${res.raw}`);
  return { raw: res.raw, result: res.body.result as T };
}

/** Connects to `GET /api/turns/:runId/stream` and parses all SSE frames until stream close. */
export async function readSseEvents(baseUrl: string, runId: string): Promise<SseFrame[]> {
  const token = TOKENS_BY_URL.get(baseUrl);
  const res = await fetch(`${baseUrl}/api/turns/${encodeURIComponent(runId)}/stream`, {
    headers: { Origin: baseUrl, Accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  assert.equal(res.status, 200, `Expected 200 SSE stream for run ${runId}`);
  assert.ok((res.headers.get('content-type') ?? '').includes('text/event-stream'));
  const raw = await res.text();
  const frames: SseFrame[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((l) => l && !l.startsWith(':'));
    if (lines.length === 0) continue;
    let event = 'message', id: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      frames.push({ event, ...(id ? { id } : {}), data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
    }
  }
  return frames;
}

/** Seeds `.ag-memory-mcp` v3.2.0 workspace store (`memories`, `dead_ends`) and `global.db` (`global_memories`). */
export function seedAgMemoryFixtures(agMemoryDataDir: string, workspaceDir: string): void {
  const storesDir = join(agMemoryDataDir, 'stores');
  mkdirSync(storesDir, { recursive: true });
  const canonicalPath = resolve(workspaceDir);
  writeFileSync(
    join(storesDir, 'projects_index.json'),
    JSON.stringify({ projects: { e2e: { canonicalPath, dbFile: 'ws-store.db' } } }, null, 2),
    'utf8',
  );

  const wsDb = new DatabaseSync(join(storesDir, 'ws-store.db'));
  try {
    wsDb.exec(`
      CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, slug TEXT, title TEXT NOT NULL, summary TEXT NOT NULL, category TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]', files_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dead_ends (id TEXT PRIMARY KEY, error_pattern TEXT NOT NULL, attempted_solution TEXT NOT NULL, root_cause TEXT NOT NULL, files_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
    `);
    const insMem = wsDb.prepare('INSERT OR REPLACE INTO memories (id, slug, title, summary, category, tags_json, files_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insMem.run('mem-arch-1', 'arch', 'OAuth Gateway Arch', 'Loopback-only SSE + SQLite WAL.', 'architecture', '["sse","sqlite"]', '["src/auth.ts"]', 'active', '2026-11-19T10:00:00Z', '2026-11-19T10:00:00Z');
    insMem.run('mem-dec-1', 'adr-1', 'ADR-01 Session Isolation', 'Quick Chats remain read-only.', 'decision', '["adr"]', '["src/policy.ts"]', 'active', '2026-11-19T11:00:00Z', '2026-11-19T11:00:00Z');
    insMem.run('mem-ses-1', 'ses-1', 'Session Log: Init', 'Promoted chat into workspace.', 'session', '["session"]', '["README.md"]', 'active', '2026-11-19T12:00:00Z', '2026-11-19T12:00:00Z');
    wsDb.prepare('INSERT OR REPLACE INTO dead_ends (id, error_pattern, attempted_solution, root_cause, files_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'de-e2e-1', 'EBUSY unlinking SQLite WAL', 'Immediate rmSync while open', 'Handle stayed open across workspace switch', '["src/runtime.ts"]', '2026-11-19T09:00:00Z',
    );
  } finally {
    wsDb.close();
  }

  const gDb = new DatabaseSync(join(agMemoryDataDir, 'global.db'));
  try {
    gDb.exec('CREATE TABLE IF NOT EXISTS global_memories (id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, category TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT \'[]\', tech_stack TEXT NOT NULL DEFAULT \'\', source_project TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);');
    gDb.prepare('INSERT OR REPLACE INTO global_memories (id, title, summary, category, tags_json, tech_stack, source_project, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'glob-pat-1', 'SSE Frame Replay Pattern', 'Replay buffered turn events before live subscriber loop.', 'pattern', '["sse","nodejs"]', 'Node 24', canonicalPath, '2026-11-19T08:00:00Z', '2026-11-19T13:00:00Z',
    );
  } finally {
    gDb.close();
  }
}
