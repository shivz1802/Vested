import crypto from 'node:crypto';
import type { Request } from 'express';
import { config } from '../config.js';

/**
 * Stateless signed session cookie `vs` = v2.<payload>.<hmac>. `demo` marks sessions created by "Start demo" or a demo persona:
 * only those may use "Viewing as" and the demo controls. A real (magic-link) session never has it.
 * CSRF: a second, script-readable cookie `vcsrf` carries HMAC("csrf."+sid); state-changing requests must echo it in X-CSRF-Token.
 */
export interface Session { u: string; sid: string; demo: boolean; exp: number }
export const DEMO_TTL_MS = 24 * 3600_000;
export const LOGIN_TTL_MS = 12 * 3600_000;

const sign = (v: string) => crypto.createHmac('sha256', config.sessionSecret).update(v).digest('base64url');
const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
export const csrfFor = (sid: string) => sign(`csrf.${sid}`);
const secure = () => (config.publicUrl.startsWith('https') || process.env.NODE_ENV === 'production' ? '; Secure' : '');

export function sessionCookies(userId: string, demo: boolean, now = Date.now()): string[] {
  const s: Session = { u: userId, sid: crypto.randomBytes(16).toString('base64url'), demo, exp: now + (demo ? DEMO_TTL_MS : LOGIN_TTL_MS) };
  const body = Buffer.from(JSON.stringify(s)).toString('base64url');
  const maxAge = Math.floor((s.exp - now) / 1000);
  return [
    `vs=v2.${body}.${sign(`v2.${body}`)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure()}`,
    `vcsrf=${csrfFor(s.sid)}; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure()}`,
  ];
}
export const clearCookies = () => ['vs=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0', 'vcsrf=; SameSite=Lax; Path=/; Max-Age=0'];

export function readSession(req: Request, now = Date.now()): Session | null {
  const m = /(?:^|;\s*)vs=([^;]+)/.exec(req.headers.cookie ?? ''); if (!m) return null;
  const parts = decodeURIComponent(m[1]).split('.');
  if (parts.length !== 3 || parts[0] !== 'v2' || !eq(parts[2], sign(`v2.${parts[1]}`))) return null;
  try {
    const s = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as Session;
    if (typeof s.u !== 'string' || typeof s.sid !== 'string' || typeof s.exp !== 'number' || s.exp <= now) return null;
    return { u: s.u, sid: s.sid, demo: s.demo === true, exp: s.exp };
  } catch { return null; }
}
export const csrfOk = (req: Request, s: Session) => { const h = req.headers['x-csrf-token']; return typeof h === 'string' && eq(h, csrfFor(s.sid)); };
