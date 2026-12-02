import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config.js';
import { getRedis } from './redis.js';
import type { SessionUser, WorkspaceMembership } from './types.js';

export const SESSION_COOKIE = 'sb_session';
const SESSION_TTL_SEC = 24 * 60 * 60;
const OIDC_STATE_TTL_SEC = 300;

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
}

interface JwkKey {
  kid?: string;
  kty: string;
  [key: string]: unknown;
}

let cachedDiscovery: { data: OidcDiscovery; fetchedAt: number } | undefined;
let cachedJwks: { keys: JwkKey[]; fetchedAt: number } | undefined;

async function getDiscovery(): Promise<OidcDiscovery> {
  if (cachedDiscovery && Date.now() - cachedDiscovery.fetchedAt < 60_000) {
    return cachedDiscovery.data;
  }
  const res = await fetch(`${config.oidc.issuer}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
  const data = (await res.json()) as OidcDiscovery;
  cachedDiscovery = { data, fetchedAt: Date.now() };
  return data;
}

async function getJwks(jwksUri: string, force = false): Promise<JwkKey[]> {
  if (!force && cachedJwks && Date.now() - cachedJwks.fetchedAt < 60_000) {
    return cachedJwks.keys;
  }
  const res = await fetch(jwksUri, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys: JwkKey[] };
  cachedJwks = { keys: body.keys || [], fetchedAt: Date.now() };
  return cachedJwks.keys;
}

async function verifyIdToken(
  idToken: string,
  jwksUri: string,
  expectedNonce: string
): Promise<Record<string, unknown>> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed id_token');
  const [headB64, bodyB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headB64, 'base64url').toString('utf8')) as {
    alg?: string;
    kid?: string;
  };
  if (header.alg !== 'RS256') throw new Error(`Unsupported alg: ${header.alg}`);

  let keys = await getJwks(jwksUri);
  let jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  if (!jwk) {
    keys = await getJwks(jwksUri, true);
    jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  }
  if (!jwk) throw new Error('Matching JWK not found');

  const publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headB64}.${bodyB64}`),
    publicKey,
    Buffer.from(sigB64, 'base64url')
  );
  if (!ok) throw new Error('Invalid id_token signature');

  const claims = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== config.oidc.issuer) throw new Error('Invalid iss');
  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(config.oidc.clientId) : aud === config.oidc.clientId;
  if (!audOk) throw new Error('Invalid aud');
  if (typeof claims.exp !== 'number' || claims.exp < now - 30) throw new Error('Expired id_token');
  if (claims.nonce !== expectedNonce) throw new Error('Invalid nonce');
  return claims;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export async function getSessionFromCookieHeader(
  cookieHeader: string | undefined
): Promise<SessionUser | null> {
  const cookies = parseCookies(cookieHeader);
  const sid = cookies[SESSION_COOKIE];
  if (!sid) return null;
  const raw = await getRedis().get(`sess:${sid}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SessionUser;
  } catch {
    return null;
  }
}

export async function handleLogin(req: Request, res: Response): Promise<void> {
  try {
    const discovery = await getDiscovery();
    const state = crypto.randomBytes(16).toString('base64url');
    const nonce = crypto.randomBytes(16).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    const returnToRaw = typeof req.query.returnTo === 'string' ? req.query.returnTo : config.webOrigin;
    const returnTo = returnToRaw.startsWith(config.webOrigin) || returnToRaw.startsWith('/')
      ? returnToRaw
      : config.webOrigin;

    await getRedis().set(
      `oidc:${state}`,
      JSON.stringify({ codeVerifier, nonce, returnTo }),
      'EX',
      OIDC_STATE_TTL_SEC
    );

    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', config.oidc.clientId);
    authUrl.searchParams.set('redirect_uri', config.oidc.redirectUri);
    authUrl.searchParams.set('scope', 'openid profile email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    if (typeof req.query.login === 'string' && /^u_[a-z0-9_]+$/i.test(req.query.login)) {
      authUrl.searchParams.set('login', req.query.login);
    }

    res.redirect(302, authUrl.toString());
  } catch (err) {
    console.error('login error:', err);
    res.status(502).json({ error: 'oidc_unavailable' });
  }
}

export async function handleCallback(req: Request, res: Response): Promise<void> {
  try {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).json({ error: 'missing_code_or_state' });
      return;
    }

    const r = getRedis();
    const stateKey = `oidc:${state}`;
    const savedRaw = await r.get(stateKey);
    await r.del(stateKey);
    if (!savedRaw) {
      res.status(400).json({ error: 'invalid_or_expired_state' });
      return;
    }

    const saved = JSON.parse(savedRaw) as {
      codeVerifier: string;
      nonce: string;
      returnTo: string;
    };
    const discovery = await getDiscovery();

    const tokenRes = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.oidc.redirectUri,
        client_id: config.oidc.clientId,
        client_secret: config.oidc.clientSecret,
        code_verifier: saved.codeVerifier,
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!tokenRes.ok) {
      const txt = await tokenRes.text().catch(() => '');
      res.status(401).json({ error: 'token_exchange_failed', detail: txt.slice(0, 200) });
      return;
    }

    const tokenData = (await tokenRes.json()) as { id_token?: string; access_token?: string };
    if (!tokenData.id_token) {
      res.status(401).json({ error: 'missing_id_token' });
      return;
    }

    const claims = await verifyIdToken(tokenData.id_token, discovery.jwks_uri, saved.nonce);
    const sub = typeof claims.sub === 'string' ? claims.sub : '';
    const workspaces = Array.isArray(claims.workspaces)
      ? (claims.workspaces as WorkspaceMembership[])
      : [];

    if (!sub) {
      res.status(401).json({ error: 'missing_sub' });
      return;
    }

    const user: SessionUser = {
      sub,
      name: typeof claims.name === 'string' ? claims.name : undefined,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      workspaces,
    };

    const sid = crypto.randomBytes(24).toString('base64url');
    await r.set(`sess:${sid}`, JSON.stringify(user), 'EX', SESSION_TTL_SEC);

    res.cookie(SESSION_COOKIE, sid, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_TTL_SEC * 1000,
    });
    res.redirect(302, saved.returnTo || config.webOrigin);
  } catch (err) {
    console.error('callback error:', err);
    res.status(401).json({ error: 'auth_failed' });
  }
}

export async function handleLogout(req: Request, res: Response): Promise<void> {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies[SESSION_COOKIE];
  if (sid) {
    await getRedis().del(`sess:${sid}`);
  }
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
}

export interface AuthedRequest extends Request {
  user?: SessionUser;
}

export async function requireAuth(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = await getSessionFromCookieHeader(req.headers.cookie);
  if (!user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  req.user = user;
  next();
}

export function hasWorkspaceAccess(user: SessionUser, workspace: string): boolean {
  return user.workspaces.some((w) => w.id === workspace);
}

export function requireWorkspaceAccess(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): void {
  const workspace =
    (typeof req.query.workspace === 'string' && req.query.workspace) ||
    (typeof req.body?.workspace === 'string' && req.body.workspace) ||
    '';

  if (!workspace) {
    res.status(400).json({ error: 'workspace is required' });
    return;
  }
  if (!req.user || !hasWorkspaceAccess(req.user, workspace)) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  next();
}
