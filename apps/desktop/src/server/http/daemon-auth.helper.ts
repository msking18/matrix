/**
 * @fileoverview Bearer sessionToken and HttpOnly cookie authentication helpers
 * for the loopback Matrix daemon control plane.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const SESSION_COOKIE_NAME = 'matrix_session';

/** Generates a 32-byte cryptographically random hex session token. */
export function generateSessionToken(): string {
  return randomBytes(32).toString('hex');
}

/** Builds an `HttpOnly; SameSite=Strict; Path=/` Set-Cookie header value for `token`. */
export function buildSessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

function safeTokenEquals(actual: string, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key !== name) continue;
    const rawVal = part.slice(eqIdx + 1).trim();
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return null;
}

/**
 * Verifies daemon authentication via `Authorization: Bearer <token>` or
 * `Cookie: matrix_session=<token>` using constant-time comparison.
 */
export function verifyDaemonAuth(req: IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) return false;
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  if (authHeader.length > 7 && authHeader.slice(0, 7).toLowerCase() === 'bearer ') {
    if (safeTokenEquals(authHeader.slice(7).trim(), expectedToken)) return true;
  }
  const cookieToken = readCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
  return cookieToken ? safeTokenEquals(cookieToken, expectedToken) : false;
}
