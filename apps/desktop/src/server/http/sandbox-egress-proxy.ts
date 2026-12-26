/**
 * @fileoverview Loopback-only HTTP & HTTPS CONNECT egress proxy for sandboxes
 * and headless browsers. Enforces domain blocklist/allowlist, DNS-rebinding SSRF
 * protection, daemon-port isolation, and host-side Vault header injection (MX-133).
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net';
import {
  assertPublicResolvedDns,
  isHostBlockedByPolicy,
  type DnsLookupFn,
} from '../turns/browser/browser-policy.helper.ts';

export interface EgressProxyPolicy {
  blockedDomains?: readonly string[];
  allowedDomains?: readonly string[];
  /** Blocked local/daemon ports that must never be reached through the proxy. */
  blockedPorts?: readonly number[];
  /** Optional host-keyed headers injected at the proxy so secrets never enter the sandbox. */
  headerInjections?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface SandboxEgressProxyOptions extends EgressProxyPolicy {
  host?: string;
  port?: number;
  lookupFn?: DnsLookupFn;
}

/**
 * Host-side egress proxy enforcing domain allowlist/blocklist, SSRF/daemon guards,
 * and credential header injection without exposing Vault keys to sandboxed processes.
 */
export class SandboxEgressProxy {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly lookupFn?: DnsLookupFn;
  private policy: Required<Pick<EgressProxyPolicy, 'blockedDomains' | 'allowedDomains' | 'blockedPorts'>> & {
    headerInjections: Record<string, Record<string, string>>;
  };
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(opts: SandboxEgressProxyOptions = {}) {
    const host = opts.host ?? '127.0.0.1';
    if (host !== '127.0.0.1' && host !== 'localhost') {
      throw new Error(`SandboxEgressProxy refuses non-loopback host "${host}"`);
    }
    this.host = host;
    this.requestedPort = opts.port ?? 0;
    this.lookupFn = opts.lookupFn;
    this.policy = {
      blockedDomains: [...(opts.blockedDomains ?? [])],
      allowedDomains: [...(opts.allowedDomains ?? [])],
      blockedPorts: [...(opts.blockedPorts ?? [4173])],
      headerInjections: cloneInjections(opts.headerInjections),
    };
  }

  /** Updates active egress policy atomically without restarting the proxy listener. */
  updatePolicy(patch: Partial<EgressProxyPolicy>): void {
    if (patch.blockedDomains) this.policy.blockedDomains = [...patch.blockedDomains];
    if (patch.allowedDomains) this.policy.allowedDomains = [...patch.allowedDomains];
    if (patch.blockedPorts) this.policy.blockedPorts = [...patch.blockedPorts];
    if (patch.headerInjections) this.policy.headerInjections = cloneInjections(patch.headerInjections);
  }

  /** Starts listening on loopback and returns the proxy URL (`http://127.0.0.1:<port>`). */
  async start(): Promise<string> {
    if (this.server && this.boundPort !== null) return this.getProxyUrl()!;
    const srv = createServer((req, res) => { void this.handleHttpRequest(req, res); });
    srv.on('connect', (req, clientSocket, head) => { void this.handleConnect(req, clientSocket as Socket, head); });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.requestedPort, this.host, () => {
        srv.off('error', reject);
        resolve();
      });
    });
    this.server = srv;
    this.boundPort = (srv.address() as AddressInfo).port;
    return this.getProxyUrl()!;
  }

  /** Stops the egress proxy server and closes active connections. */
  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  /** Returns the active proxy URL, or `null` when stopped. */
  getProxyUrl(): string | null {
    return this.boundPort === null ? null : `http://${this.host}:${this.boundPort}`;
  }

  /** Evaluates target host/port against blocklist, allowlist, daemon ports, and DNS SSRF guard. */
  async validateTarget(hostname: string, port: number): Promise<void> {
    const cleanHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (this.policy.blockedPorts.includes(port) && (cleanHost === '127.0.0.1' || cleanHost === 'localhost' || cleanHost === '::1')) {
      throw new Error(`Blocked access to Matrix daemon port ${port}.`);
    }
    const domainCheck = isHostBlockedByPolicy(cleanHost, this.policy.blockedDomains, this.policy.allowedDomains);
    if (domainCheck.blocked) {
      throw new Error(domainCheck.reason ?? `Blocked host "${cleanHost}".`);
    }
    await assertPublicResolvedDns(cleanHost, this.lookupFn);
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let targetUrl: URL;
    try {
      targetUrl = new URL(req.url ?? '');
      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        throw new Error(`Unsupported proxy protocol "${targetUrl.protocol}"`);
      }
      const port = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
      await this.validateTarget(targetUrl.hostname, port);
    } catch (err) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end(err instanceof Error ? err.message : 'Blocked by egress proxy');
      return;
    }

    const hostKey = targetUrl.hostname.toLowerCase();
    const injected = this.policy.headerInjections[hostKey] ?? {};
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, ...injected };
    delete headers['proxy-connection'];
    headers.host = targetUrl.host;

    const upstream = httpRequest({
      hostname: targetUrl.hostname,
      port: Number(targetUrl.port || 80),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: req.method,
      headers,
    }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`Upstream error: ${err.message}`);
    });
    req.pipe(upstream);
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    const raw = req.url ?? '';
    const lastColon = raw.lastIndexOf(':');
    const hostname = lastColon > 0 ? raw.slice(0, lastColon).replace(/^\[|\]$/g, '') : raw;
    const port = lastColon > 0 ? Number(raw.slice(lastColon + 1)) : 443;

    try {
      if (!Number.isFinite(port) || port <= 0 || port > 65535) throw new Error(`Invalid port: ${port}`);
      await this.validateTarget(hostname, port);
    } catch (err) {
      clientSocket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${err instanceof Error ? err.message : 'Blocked'}\r\n`);
      clientSocket.destroy();
      return;
    }

    const upstream = netConnect(port, hostname, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => { clientSocket.destroy(); });
    clientSocket.on('error', () => { upstream.destroy(); });
  }
}

function cloneInjections(
  src?: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!src) return out;
  for (const [host, headers] of Object.entries(src)) {
    out[host.toLowerCase()] = { ...headers };
  }
  return out;
}
