/**
 * @fileoverview Loopback-bound HTTP, SSE & JSON IPC control-plane server (`127.0.0.1:4173`)
 * enforcing Bearer/cookie auth, strict CSP, origin checks, SSE event/turn streams, and provenance routes.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildContentSecurityPolicy } from '../../main/security-options.ts';
import type { DesktopIpcChannelMap } from '../../ipc/ipc-contracts.ts';
import { buildSessionCookieHeader, generateSessionToken, verifyDaemonAuth } from './daemon-auth.helper.ts';
import { handleDaemonRoute } from './daemon-routes.helper.ts';
import { guardTurnRoute, isAllowedOrigin, isProtectedApiPath, readJsonBody, sendJson } from './http-utils.helper.ts';
import { handleDaemonEventsSse, parseSseTopics } from './sse-events-route.ts';
import { handleNodeEventsSse, handleTurnSseStream } from './sse-turn-route.ts';
import { handleAttachmentRoute } from './attachment-route.ts';
import { handleMcpOAuthRoute } from './mcp-oauth-route.ts';
import { bootstrapWorkspaceControlPlane, type BootstrappedControlPlane } from '../workspace/workspace-bootstrap.ts';

/** Configuration options for `ControlPlaneServer`. */
export interface ControlPlaneServerOptions {
  workspaceDir?: string | null; dbPath?: string; host?: string; port?: number; authToken?: string;
  masterPassphrase?: string; enableLiveHardware?: boolean; uiDir?: string; controlPlane?: BootstrappedControlPlane;
  globalDbPath?: string; mcpGlobalPath?: string; skillsGlobalDir?: string; agMemoryDataDir?: string; seedDemo?: boolean; devCookieOnRoot?: boolean;
  onShutdownRequested?: () => Promise<void> | void; getDaemonStatus?: () => Record<string, unknown>;
}

/** Bound loopback network coordinates of a running `ControlPlaneServer`. */
export interface ControlPlaneAddress { host: string; port: number; url: string; }

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
};

/** Localhost-only HTTP server exposing UI assets, `/api/health`, `/api/ipc`, SSE streams, and provenance routes. */
export class ControlPlaneServer {
  private readonly options: ControlPlaneServerOptions;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly uiDir: string;
  private readonly authToken: string;
  private server: Server | null = null;
  private address: ControlPlaneAddress | null = null;
  private readonly startedAt = new Date().toISOString();
  private plane: BootstrappedControlPlane | null;
  private ownsPlane: boolean;

  /** Creates a new `ControlPlaneServer` bound strictly to loopback (`127.0.0.1` or `localhost`). */
  constructor(options: ControlPlaneServerOptions = {}) {
    const host = options.host ?? '127.0.0.1';
    if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`ControlPlaneServer refuses non-loopback host "${host}"`);
    this.options = options; this.host = host; this.requestedPort = options.port ?? 4173;
    this.authToken = options.authToken?.trim() || generateSessionToken();
    this.uiDir = options.uiDir ? resolve(options.uiDir) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'ui');
    this.plane = options.controlPlane ?? null; this.ownsPlane = !options.controlPlane;
  }

  /** Returns the active Bearer / HttpOnly cookie session token for this server instance. */
  getAuthToken(): string { return this.authToken; }

  /** Bootstraps workspace state (if needed) and starts listening on loopback. */
  async start(): Promise<ControlPlaneAddress> {
    if (this.address) return this.address;
    if (!this.plane) {
      this.plane = await bootstrapWorkspaceControlPlane({
        workspaceDir: this.options.workspaceDir, dbPath: this.options.dbPath,
        masterPassphrase: this.options.masterPassphrase, enableLiveHardware: this.options.enableLiveHardware,
        globalDbPath: this.options.globalDbPath, mcpGlobalPath: this.options.mcpGlobalPath,
        skillsGlobalDir: this.options.skillsGlobalDir, agMemoryDataDir: this.options.agMemoryDataDir,
        seedDemo: this.options.seedDemo,
      });
      this.ownsPlane = true;
    }
    const server = createServer((req, res) => { void this.handleRequest(req, res); });
    server.requestTimeout = 0;
    await new Promise<void>((resListen, rejListen) => {
      server.once('error', rejListen);
      server.listen(this.requestedPort, this.host, () => { server.off('error', rejListen); resListen(); });
    });
    this.server = server;
    const info = server.address() as AddressInfo;
    this.address = { host: this.host, port: info.port, url: `http://${this.host}:${info.port}` };
    this.plane?.mcpOAuth?.setRedirectBaseUrl(this.address.url);
    return this.address;
  }

  /** Stops the HTTP server and closes owned SQLite/Vault resources. */
  async stop(): Promise<void> {
    if (this.ownsPlane && this.plane) this.plane.turnRunner?.abortAll();
    if (this.server) {
      const srv = this.server; this.server = null; this.address = null;
      const closePromise = new Promise<void>((resClose, rejClose) => srv.close((err) => (err ? rejClose(err) : resClose())));
      srv.closeAllConnections?.();
      await closePromise;
    }
    if (this.ownsPlane && this.plane) { this.plane.close(); this.plane = null; }
  }

  /** Returns the active loopback bind address, or `null` when stopped. */
  getAddress(): ControlPlaneAddress | null { return this.address; }
  /** Returns the underlying `BootstrappedControlPlane`, or `null` before `start()`. */
  getControlPlane(): BootstrappedControlPlane | null { return this.plane; }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY');
    const plane = this.plane, addr = this.address;
    if (!plane || !addr) { sendJson(res, 503, { ok: false, error: 'Control plane not initialized' }); return; }

    const url = new URL(req.url ?? '/', addr.url);
    if (url.pathname === '/api/health' && req.method === 'GET') { sendJson(res, 200, { ok: true, pid: process.pid, workspaceDir: plane.workspaceDir || null, projectId: plane.projectId || null }); return; }
    if (await handleMcpOAuthRoute(req, res, url, plane.mcpOAuth)) return;
    if (isProtectedApiPath(url.pathname) && !verifyDaemonAuth(req, this.authToken)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid daemon session token' });
      return;
    }
    if (handleDaemonRoute(req, res, url, addr.port, { plane, startedAt: this.startedAt, getStatus: this.options.getDaemonStatus, onShutdown: () => (this.options.onShutdownRequested ? this.options.onShutdownRequested() : this.stop()) })) return;
    if (url.pathname === '/api/events') {
      if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); sendJson(res, 405, { ok: false, error: 'Method not allowed; use GET' }); return; }
      if (!isAllowedOrigin(req, addr.port)) { sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin event stream request' }); return; }
      handleDaemonEventsSse(req, res, plane.eventBus, parseSseTopics(url.searchParams.get('topics')));
      return;
    }
    const wsId = url.searchParams.get('workspaceId') ?? undefined;
    if (url.pathname === '/api/attachments' || (url.pathname.startsWith('/api/provenance/') && req.method === 'GET')) {
      try {
        if (url.pathname === '/api/attachments') { handleAttachmentRoute(req, res, url, { workspaceDir: plane.resolveRuntime(wsId).workspaceDir, globalDbPath: plane.globalRegistry?.dbPath }); return; }
        if (url.pathname === '/api/provenance/treemap') { sendJson(res, 200, plane.getProvenanceTreemap(wsId)); return; }
        if (url.pathname === '/api/provenance/blame') { sendJson(res, 200, plane.getProvenanceBlame(url.searchParams.get('filePath') ?? url.searchParams.get('file') ?? undefined, wsId)); return; }
      } catch (err) { sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) }); return; }
    }
    const streamMatch = url.pathname.match(/^\/api\/turns\/([^/]+)\/stream$/);
    if (streamMatch) {
      const runId = guardTurnRoute(req, res, 'GET', streamMatch[1], addr.port);
      if (runId && (!plane.turnRunner || !handleTurnSseStream(req, res, runId, plane.turnRunner))) sendJson(res, 404, { ok: false, error: `Unknown turn run "${runId}"` });
      return;
    }
    const abortMatch = url.pathname.match(/^\/api\/turns\/([^/]+)\/abort$/);
    if (abortMatch) {
      const runId = guardTurnRoute(req, res, 'POST', abortMatch[1], addr.port);
      if (runId) sendJson(res, 200, { ok: true, runId, aborted: Boolean(await plane.turnRunner?.abortRun(runId)) });
      return;
    }
    const nodeEvtMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/events$/);
    if (nodeEvtMatch) {
      const nodeId = guardTurnRoute(req, res, 'GET', nodeEvtMatch[1], addr.port);
      if (nodeId && (!plane.turnRunner || !handleNodeEventsSse(req, res, nodeId, plane.turnRunner))) sendJson(res, 404, { ok: false, error: `Unknown node "${nodeId}"` });
      return;
    }
    if (url.pathname === '/api/ipc') { await this.handleIpc(req, res, addr.port, plane); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { ok: false, error: 'Method not allowed' }); return; }
    this.serveStaticAsset(url.pathname, req.method === 'HEAD', res);
  }

  private async handleIpc(req: IncomingMessage, res: ServerResponse, port: number, plane: BootstrappedControlPlane): Promise<void> {
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); sendJson(res, 405, { ok: false, error: 'Method not allowed; use POST /api/ipc' }); return; }
    if (!isAllowedOrigin(req, port)) { sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin IPC request' }); return; }
    try {
      const body = (await readJsonBody(req)) as { channel?: unknown; payload?: unknown };
      if (!body || typeof body.channel !== 'string' || body.channel.trim().length === 0) {
        sendJson(res, 400, { ok: false, error: 'IPC request requires a non-empty string channel' }); return;
      }
      sendJson(res, 200, { ok: true, result: await plane.router.handle(body.channel as keyof DesktopIpcChannelMap, body.payload as never) });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private serveStaticAsset(pathname: string, headOnly: boolean, res: ServerResponse): void {
    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch { sendJson(res, 400, { ok: false, error: 'Malformed path' }); return; }
    if (decoded.includes('\0')) { sendJson(res, 400, { ok: false, error: 'Invalid path' }); return; }
    const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const target = resolve(this.uiDir, rel);
    if (target !== this.uiDir && !target.startsWith(`${this.uiDir}${sep}`)) { sendJson(res, 403, { ok: false, error: 'Forbidden path traversal' }); return; }
    if (!existsSync(target) || !statSync(target).isFile()) { sendJson(res, 404, { ok: false, error: 'Asset not found' }); return; }
    const ext = extname(target).toLowerCase();
    const headers: Record<string, string> = { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-store' };
    if (ext === '.html') {
      headers['Content-Security-Policy'] = buildContentSecurityPolicy();
      if (this.options.devCookieOnRoot === true) headers['Set-Cookie'] = buildSessionCookieHeader(this.authToken);
    }
    res.writeHead(200, headers);
    res.end(headOnly ? undefined : readFileSync(target));
  }
}

const isEntrypoint = process.argv[1] ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href : false;
if (isEntrypoint) {
  const port = Number(process.env.MATRIX_PORT ?? '4173');
  const srv = new ControlPlaneServer({ workspaceDir: process.env.MATRIX_WORKSPACE_DIR?.trim() || null, port: Number.isFinite(port) ? port : 4173 });
  srv.start().then((addr) => {
    console.log(`Matrix Control Plane listening at ${addr.url}`);
    const shutdown = () => { void srv.stop().finally(() => process.exit(0)); };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  }).catch((err) => { console.error(err); process.exit(1); });
}
