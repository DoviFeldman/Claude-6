/**
 * Login for the single user of this app.
 *
 * There is no separate password: the browser derives a login key from the
 * identity passphrase (see core/keystore) and we keep only its hash. Knowing
 * it does not help anyone open the identity.
 *
 * Until setup is done nobody can log in, so an instance reachable from
 * elsewhere asks for a one-time setup code printed in its log.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { verifyRelayAuthHeader } from '@enveloped/core';
import type { AppDb } from './db.js';

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const FAILURE_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILURES = 10;
const VERIFIER_KEY = 'loginVerifier';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function sameString(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
}

export function isLoginKey(x: unknown): x is string {
  return typeof x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(x);
}

export class Auth {
  private sessions = new Map<string, number>();
  private failures = new Map<string, { count: number; resetAt: number }>();
  private cookieName: string;

  constructor(
    private db: AppDb,
    private setupCode: string | null,
  ) {
    // Cookies ignore ports, so two instances on one host need distinct names.
    let id = db.getSetting('instanceId');
    if (!id) {
      id = randomBytes(6).toString('hex');
      db.setSetting('instanceId', id);
    }
    this.cookieName = `enveloped_${id}`;
  }

  isSetUp(): boolean {
    return Boolean(this.db.getSetting('lockedIdentity'));
  }

  /** Set up by a version without login: the first successful unlock enables it. */
  needsLoginUpgrade(): boolean {
    return this.isSetUp() && !this.db.getSetting(VERIFIER_KEY);
  }

  get setupCodeRequired(): boolean {
    return this.setupCode !== null;
  }

  checkSetupCode(given: unknown): boolean {
    if (this.setupCode === null) return true;
    return typeof given === 'string' && sameString(given.trim(), this.setupCode);
  }

  enableLogin(loginKey: string): void {
    this.db.setSetting(VERIFIER_KEY, sha256(loginKey));
  }

  /** `proof` is a signature by the identity key, needed only for the upgrade case. */
  checkLogin(loginKey: string, proof: unknown): boolean {
    const verifier = this.db.getSetting(VERIFIER_KEY);
    if (verifier) return sameString(sha256(loginKey), verifier);
    const locked = this.db.getSetting('lockedIdentity');
    if (!locked || typeof proof !== 'string') return false;
    const signed = verifyRelayAuthHeader(proof, 'POST', '/api/login', loginKey);
    if (!signed || signed.publicKey !== (JSON.parse(locked) as { publicKey: string }).publicKey) {
      return false;
    }
    this.enableLogin(loginKey);
    return true;
  }

  isThrottled(ip: string): boolean {
    const f = this.failures.get(ip);
    return Boolean(f && f.resetAt > Date.now() && f.count >= MAX_FAILURES);
  }

  recordFailure(ip: string): void {
    const now = Date.now();
    for (const [key, f] of this.failures) if (f.resetAt <= now) this.failures.delete(key);
    const f = this.failures.get(ip) ?? { count: 0, resetAt: now + FAILURE_WINDOW_MS };
    f.count++;
    this.failures.set(ip, f);
  }

  startSession(req: FastifyRequest, reply: FastifyReply): void {
    const now = Date.now();
    for (const [key, expires] of this.sessions) if (expires <= now) this.sessions.delete(key);
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(sha256(token), now + SESSION_MS);
    const secure = req.protocol === 'https' ? '; Secure' : '';
    void reply.header(
      'set-cookie',
      `${this.cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict${secure}`,
    );
  }

  isAuthenticated(req: FastifyRequest): boolean {
    const prefix = `${this.cookieName}=`;
    const cookie = (req.headers.cookie ?? '')
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(prefix));
    if (!cookie) return false;
    const expires = this.sessions.get(sha256(cookie.slice(prefix.length)));
    return expires !== undefined && expires > Date.now();
  }
}
