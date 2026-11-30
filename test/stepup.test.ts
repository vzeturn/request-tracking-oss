import { describe, expect, it } from 'vitest';
import type { Actor, Env } from '../src/env';
import worker from '../src/index';
import { saveUser } from '../src/services/admin';
import { requireStepUp, sendStepUpCode, stepUpState, verifyStepUpCode } from '../src/services/stepup';
import { passkeyAuthOptions, passkeyAuthVerify, passkeyRegisterOptions, passkeyRegisterVerify, type WebAuthnPort } from '../src/services/stepupPasskey';
import { createDeviceLink } from '../src/sessions';
import { OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** Step-up (ADR 0039): e-mailed 6-digit code (hashed, 10 min, 5 tries) and passkeys, both bound to the session. */

const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
const raw = (env: Env) => (env.DB as unknown as { raw: { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown } } }).raw;
const ADMIN: Actor = { ...PARTNER, id: 'admin@acme.example' };

async function setup() {
  const mails: Array<{ to: string; text: string; html: string }> = [];
  const env = testEnv({
    EMAIL_FROM: 'rt@hubsite.example', EMAIL: { send: async (m: { to: string; text: string; html: string }) => { mails.push(m); return {}; } } as never,
  } as Partial<Env>);
  await saveUser(ctxOf(env, OWNER), { email: ADMIN.id, name: 'Quản trị', org: 'acme', role: 'partner', active: true, org_admin: true });
  const session = async (): Promise<number> => {
    await (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> })
      .fetch(new Request(`https://rt.test/device/${await createDeviceLink(env, ADMIN.id, 'Laptop')}`), env, exec);
    return (raw(env).prepare('SELECT MAX(id) AS id FROM sessions').get() as { id: number }).id;
  };
  return { env, mails, ctx: ctxOf(env, ADMIN), session };
}

const codeOf = (mail: { text: string }) => /(\d{6})/.exec(mail.text)![1]!;

describe('e-mailed step-up code', () => {
  it('mails a code to the user, stores only its salted hash, and marks the session', async () => {
    const { env, mails, ctx, session } = await setup();
    const id = await session();
    await expect(requireStepUp(ctx, id)).rejects.toMatchObject({ code: 'STEP_UP' });
    await sendStepUpCode(ctx, id);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.to).toBe(ADMIN.id);
    const code = codeOf(mails[0]!);
    expect(JSON.stringify(raw(env).prepare('SELECT * FROM stepup_codes').all())).not.toContain(code);
    const state = await verifyStepUpCode(ctx, id, code);
    expect(state).toMatchObject({ fresh: true, method: 'email_code' });
    await expect(requireStepUp(ctx, id)).resolves.toBeUndefined();
    // The code is spent and the step-up does not carry to another session.
    await expect(verifyStepUpCode(ctx, id, code)).rejects.toMatchObject({ code: 'CODE_EXPIRED' });
    await expect(requireStepUp(ctx, await session())).rejects.toMatchObject({ code: 'STEP_UP' });
  });

  it('spends the code after five wrong tries and refuses an expired one', async () => {
    const { env, mails, ctx, session } = await setup();
    const id = await session();
    await sendStepUpCode(ctx, id);
    const right = codeOf(mails[0]!);
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) await expect(verifyStepUpCode(ctx, id, wrong)).rejects.toMatchObject({ status: 400 });
    await expect(verifyStepUpCode(ctx, id, right)).rejects.toMatchObject({ code: 'CODE_EXPIRED' });
    await sendStepUpCode(ctx, id);
    raw(env).prepare('UPDATE stepup_codes SET expires_at = ?').get('2020-01-01T00:00:00.000Z');
    await expect(verifyStepUpCode(ctx, id, codeOf(mails[1]!))).rejects.toMatchObject({ code: 'CODE_EXPIRED' });
    expect((await stepUpState(ctx, id)).fresh).toBe(false);
  });

  it('limits codes per hour, needs a session and refuses non-admins', async () => {
    const { ctx, session } = await setup();
    const id = await session();
    for (let i = 0; i < 5; i += 1) await sendStepUpCode(ctx, id);
    await expect(sendStepUpCode(ctx, id)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(sendStepUpCode(ctx, null)).rejects.toMatchObject({ code: 'STEP_UP_SESSION' });
    await expect(sendStepUpCode(ctxOf(ctx.env, PARTNER), id)).rejects.toMatchObject({ status: 403 });
  });
});

/** WebAuthn faked at the boundary: the port checks only that the browser answered the challenge it was given. */
function fakePort(): WebAuthnPort & { verifiedWith: string[] } {
  const verifiedWith: string[] = [];
  let n = 0;
  return {
    verifiedWith,
    async registrationOptions({ rpID }) { n += 1; return { challenge: `reg-${n}`, rp: { id: rpID } }; },
    async verifyRegistration({ response, challenge, rpID }) {
      verifiedWith.push(`${rpID}:${challenge}`);
      const ok = (response as { challenge?: string }).challenge === challenge;
      return { verified: ok, credential: ok ? { id: 'cred-1', publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'] } : undefined };
    },
    async authenticationOptions() { n += 1; return { challenge: `auth-${n}` }; },
    async verifyAuthentication({ response, challenge, credential }) {
      verifiedWith.push(challenge);
      return { verified: (response as { challenge?: string }).challenge === challenge && credential.id === 'cred-1', newCounter: credential.counter + 1 };
    },
  };
}

describe('passkey step-up', () => {
  it('registers only after a fresh step-up, then steps up a new session by passkey', async () => {
    const { env, mails, ctx, session } = await setup();
    const port = fakePort();
    const first = await session();
    await expect(passkeyRegisterOptions(ctx, first, port)).rejects.toMatchObject({ code: 'STEP_UP' });
    await expect(passkeyAuthOptions(ctx, first, port)).rejects.toMatchObject({ code: 'NO_PASSKEY' });
    await sendStepUpCode(ctx, first);
    await verifyStepUpCode(ctx, first, codeOf(mails[0]!));
    const reg = await passkeyRegisterOptions(ctx, first, port);
    expect(reg).toMatchObject({ rp: { id: 'rt.test' } });
    const state = await passkeyRegisterVerify(ctx, first, { response: { id: 'cred-1', challenge: reg.challenge }, label: 'MacBook' }, port);
    expect(state.passkeys).toBe(1);
    // The challenge is single-use.
    await expect(passkeyRegisterVerify(ctx, first, { response: { challenge: reg.challenge } }, port)).rejects.toMatchObject({ code: 'CHALLENGE_EXPIRED' });

    const second = await session();
    const auth = await passkeyAuthOptions(ctx, second, port);
    await expect(passkeyAuthVerify(ctx, second, { response: { id: 'cred-1', challenge: 'forged' } }, port)).rejects.toMatchObject({ code: 'PASSKEY_FAILED' });
    const again = await passkeyAuthOptions(ctx, second, port);
    expect(again.challenge).not.toBe(auth.challenge);
    const done = await passkeyAuthVerify(ctx, second, { response: { id: 'cred-1', challenge: again.challenge } }, port);
    expect(done).toMatchObject({ fresh: true, method: 'passkey' });
    expect((raw(env).prepare('SELECT counter FROM stepup_passkeys').get() as { counter: number }).counter).toBe(1);
  });

  it('refuses an unknown credential', async () => {
    const { mails, ctx, session } = await setup();
    const port = fakePort();
    const id = await session();
    await sendStepUpCode(ctx, id);
    await verifyStepUpCode(ctx, id, codeOf(mails[0]!));
    const reg = await passkeyRegisterOptions(ctx, id, port);
    await passkeyRegisterVerify(ctx, id, { response: { challenge: reg.challenge } }, port);
    await passkeyAuthOptions(ctx, id, port);
    await expect(passkeyAuthVerify(ctx, id, { response: { id: 'someone-else' } }, port)).rejects.toMatchObject({ code: 'PASSKEY_FAILED' });
  });
});
