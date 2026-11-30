import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransportFuture, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { AppError, forbidden, nowIso, type Env } from '../env';
import type { Ctx } from './context';
import { isLibraryAdmin, markStepUp, requireSession, requireStepUp, stepUpState, type StepUpState } from './stepup';

/**
 * Passkey step-up (ADR 0039): WebAuthn with user verification required, relying party = the hub's own host.
 * Adding a passkey is itself sensitive, so it needs a fresh step-up first (the e-mailed code for the very first one).
 * The library sits behind `WebAuthnPort` so tests can fake the cryptography at the boundary.
 */

const CHALLENGE_MS = 5 * 60_000;
const MAX_PASSKEYS = 10;

export interface StoredCredential { id: string; publicKey: Uint8Array; counter: number; transports: string[] }

export interface WebAuthnPort {
  registrationOptions(input: { rpID: string; email: string; userID: Uint8Array; exclude: StoredCredential[] }): Promise<{ challenge: string } & Record<string, unknown>>;
  verifyRegistration(input: { response: unknown; challenge: string; origin: string; rpID: string }):
    Promise<{ verified: boolean; credential?: { id: string; publicKey: Uint8Array; counter: number; transports: string[] } }>;
  authenticationOptions(input: { rpID: string; allow: StoredCredential[] }): Promise<{ challenge: string } & Record<string, unknown>>;
  verifyAuthentication(input: { response: unknown; challenge: string; origin: string; rpID: string; credential: StoredCredential }):
    Promise<{ verified: boolean; newCounter: number }>;
}

const transportsOf = (list: string[]) => list as AuthenticatorTransportFuture[];

export const simpleWebAuthn: WebAuthnPort = {
  async registrationOptions({ rpID, email, userID, exclude }) {
    return await generateRegistrationOptions({
      rpName: 'Request Tracking', rpID, userName: email, userID: userID as Uint8Array<ArrayBuffer>, attestationType: 'none',
      excludeCredentials: exclude.map((c) => ({ id: c.id, transports: transportsOf(c.transports) })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    }) as unknown as { challenge: string } & Record<string, unknown>;
  },
  async verifyRegistration({ response, challenge, origin, rpID }) {
    const result = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: true,
    });
    const credential = result.registrationInfo?.credential;
    return {
      verified: result.verified,
      credential: credential ? { id: credential.id, publicKey: credential.publicKey, counter: credential.counter, transports: credential.transports ?? [] } : undefined,
    };
  },
  async authenticationOptions({ rpID, allow }) {
    return await generateAuthenticationOptions({
      rpID, userVerification: 'required', allowCredentials: allow.map((c) => ({ id: c.id, transports: transportsOf(c.transports) })),
    }) as unknown as { challenge: string } & Record<string, unknown>;
  },
  async verifyAuthentication({ response, challenge, origin, rpID, credential }) {
    const result = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: true,
      credential: { id: credential.id, publicKey: credential.publicKey as Uint8Array<ArrayBuffer>, counter: credential.counter, transports: transportsOf(credential.transports) },
    });
    return { verified: result.verified, newCounter: result.authenticationInfo.newCounter };
  },
};

const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (text: string): Uint8Array => {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
};

/** The relying party: the hub's own host and the exact origin pages are served from. */
const relyingParty = (env: Env): { rpID: string; origin: string } => {
  const url = new URL(env.PUBLIC_URL);
  return { rpID: url.hostname, origin: url.origin };
};

type CredRow = { credential_id: string; public_key: string; counter: number; transports: string };

async function credentials(env: Env, email: string): Promise<StoredCredential[]> {
  const { results } = await env.DB.prepare('SELECT credential_id, public_key, counter, transports FROM stepup_passkeys WHERE email = ?')
    .bind(email).all<CredRow>();
  return results.map((row) => ({
    id: row.credential_id, publicKey: fromB64url(row.public_key), counter: row.counter,
    transports: (() => { try { return JSON.parse(row.transports) as string[]; } catch { return []; } })(),
  }));
}

async function saveChallenge(env: Env, session: number, email: string, kind: 'register' | 'authenticate', challenge: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare('INSERT INTO stepup_challenges (session_id, email, kind, challenge, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(session, email, kind, challenge, new Date(now + CHALLENGE_MS).toISOString(), new Date(now).toISOString()).run();
}

/** Spends the latest live challenge of this session and kind; a challenge is good for one answer only. */
async function spendChallenge(env: Env, session: number, email: string, kind: 'register' | 'authenticate'): Promise<string> {
  const now = nowIso();
  const row = await env.DB.prepare(
    `UPDATE stepup_challenges SET used_at = ? WHERE id = (
       SELECT id FROM stepup_challenges WHERE session_id = ? AND email = ? AND kind = ? AND used_at = '' AND expires_at > ?
       ORDER BY id DESC LIMIT 1) RETURNING challenge`,
  ).bind(now, session, email, kind, now).first<{ challenge: string }>();
  if (!row) throw new AppError(400, 'CHALLENGE_EXPIRED', 'Phiên xác minh đã hết hạn. Hãy thử lại.');
  return row.challenge;
}

const failed = () => new AppError(400, 'PASSKEY_FAILED', 'Không xác minh được khoá truy cập. Thử lại hoặc dùng mã qua e-mail.');

async function assertAdmin(ctx: Ctx): Promise<void> {
  if (!(await isLibraryAdmin(ctx))) throw forbidden('Chỉ quản trị viên của tổ chức mới cần xác minh lại.');
}

export async function passkeyRegisterOptions(ctx: Ctx, sessionId: number | null, port: WebAuthnPort = simpleWebAuthn): Promise<Record<string, unknown>> {
  await assertAdmin(ctx);
  const session = requireSession(sessionId);
  await requireStepUp(ctx, session);
  const existing = await credentials(ctx.env, ctx.actor.id);
  if (existing.length >= MAX_PASSKEYS) throw new AppError(409, 'PASSKEY_LIMIT', `Mỗi người tối đa ${MAX_PASSKEYS} khoá truy cập.`);
  const { rpID } = relyingParty(ctx.env);
  const userID = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`rt-user:${ctx.actor.id}`)));
  const options = await port.registrationOptions({ rpID, email: ctx.actor.id, userID, exclude: existing });
  await saveChallenge(ctx.env, session, ctx.actor.id, 'register', options.challenge);
  return options;
}

export async function passkeyRegisterVerify(
  ctx: Ctx, sessionId: number | null, body: Record<string, unknown>, port: WebAuthnPort = simpleWebAuthn,
): Promise<StepUpState> {
  await assertAdmin(ctx);
  const session = requireSession(sessionId);
  await requireStepUp(ctx, session);
  const challenge = await spendChallenge(ctx.env, session, ctx.actor.id, 'register');
  const { rpID, origin } = relyingParty(ctx.env);
  let result: Awaited<ReturnType<WebAuthnPort['verifyRegistration']>>;
  try {
    result = await port.verifyRegistration({ response: body.response, challenge, origin, rpID });
  } catch (error) {
    console.warn(JSON.stringify({ event: 'passkey_register_rejected', email: ctx.actor.id, error: String(error) }));
    throw failed();
  }
  if (!result.verified || !result.credential) throw failed();
  const label = typeof body.label === 'string' ? body.label.trim().slice(0, 60) : '';
  const c = result.credential;
  await ctx.env.DB.prepare(
    `INSERT INTO stepup_passkeys (credential_id, email, public_key, counter, transports, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (credential_id) DO NOTHING`,
  ).bind(c.id, ctx.actor.id, b64url(c.publicKey), c.counter, JSON.stringify(c.transports), label, nowIso()).run();
  console.info(JSON.stringify({ event: 'passkey_registered', email: ctx.actor.id }));
  return stepUpState(ctx, session);
}

export async function passkeyAuthOptions(ctx: Ctx, sessionId: number | null, port: WebAuthnPort = simpleWebAuthn): Promise<Record<string, unknown>> {
  await assertAdmin(ctx);
  const session = requireSession(sessionId);
  const allow = await credentials(ctx.env, ctx.actor.id);
  if (allow.length === 0) throw new AppError(409, 'NO_PASSKEY', 'Bạn chưa có khoá truy cập. Hãy dùng mã qua e-mail.');
  const options = await port.authenticationOptions({ rpID: relyingParty(ctx.env).rpID, allow });
  await saveChallenge(ctx.env, session, ctx.actor.id, 'authenticate', options.challenge);
  return options;
}

export async function passkeyAuthVerify(
  ctx: Ctx, sessionId: number | null, body: Record<string, unknown>, port: WebAuthnPort = simpleWebAuthn,
): Promise<StepUpState> {
  await assertAdmin(ctx);
  const session = requireSession(sessionId);
  const challenge = await spendChallenge(ctx.env, session, ctx.actor.id, 'authenticate');
  const response = body.response as { id?: unknown } | undefined;
  const credential = (await credentials(ctx.env, ctx.actor.id)).find((c) => c.id === response?.id);
  if (!credential) throw failed();
  const { rpID, origin } = relyingParty(ctx.env);
  let result: Awaited<ReturnType<WebAuthnPort['verifyAuthentication']>>;
  try {
    result = await port.verifyAuthentication({ response, challenge, origin, rpID, credential });
  } catch (error) {
    console.warn(JSON.stringify({ event: 'passkey_auth_rejected', email: ctx.actor.id, error: String(error) }));
    throw failed();
  }
  if (!result.verified) throw failed();
  await ctx.env.DB.prepare('UPDATE stepup_passkeys SET counter = ?, last_used_at = ? WHERE credential_id = ? AND email = ?')
    .bind(result.newCounter, nowIso(), credential.id, ctx.actor.id).run();
  await markStepUp(ctx.env, session, ctx.actor.id, 'passkey');
  return stepUpState(ctx, session);
}
