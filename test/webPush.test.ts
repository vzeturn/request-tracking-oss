import { describe, expect, it, vi } from 'vitest';
import {
  b64urlDecode, b64urlEncode, configuredVapidKeys, encryptPayload, parseSubscription, pushOwners, sendTestPush, subscribe, unsubscribe, vapidJwt, vapidKeys,
} from '../src/services/webPush';
import { AGENT, OTHER_PARTNER, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// RFC 8291 Appendix A.
const RFC = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

async function vapidEnv(overrides: Record<string, string> = {}) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey) as ArrayBuffer);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const env = testEnv({ VAPID_PUBLIC_KEY: b64urlEncode(raw), VAPID_PRIVATE_KEY: jwk.d!, VAPID_SUBJECT: 'mailto:ops@example.com', ...overrides });
  return { env, pair, raw, jwk };
}

/** A real browser-side key pair, as PushSubscription.toJSON() hands it over. */
async function browserKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey) as ArrayBuffer);
  return { p256dh: b64urlEncode(raw), auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))) };
}

const FCM = 'https://fcm.googleapis.com/fcm/send/abc';

describe('RFC 8291 encryption', () => {
  it('reproduces the Appendix A message byte for byte', async () => {
    const body = await encryptPayload(b64urlDecode(RFC.plaintext), RFC.uaPublic, RFC.auth, {
      salt: b64urlDecode(RFC.salt), serverKeys: { publicKey: b64urlDecode(RFC.asPublic), privateKey: RFC.asPrivate },
    });
    expect(b64urlEncode(body)).toBe(RFC.body);
  });

  it('uses a fresh salt and server key for every message', async () => {
    const keys = await browserKeys();
    const a = await encryptPayload(new TextEncoder().encode('xin chào'), keys.p256dh, keys.auth);
    const b = await encryptPayload(new TextEncoder().encode('xin chào'), keys.p256dh, keys.auth);
    expect(b64urlEncode(a.slice(0, 16))).not.toBe(b64urlEncode(b.slice(0, 16)));
    expect(a[20]).toBe(65);
  });

  it('refuses a payload that does not fit one record', async () => {
    const keys = await browserKeys();
    await expect(encryptPayload(new Uint8Array(4000), keys.p256dh, keys.auth)).rejects.toThrow(/too large/);
  });
});

describe('VAPID', () => {
  it('signs an ES256 JWT for the push service origin that verifies with the public key', async () => {
    const { env, pair, raw } = await vapidEnv();
    const keys = (await vapidKeys(env))!;
    expect(keys.publicKey).toBe(b64urlEncode(raw));
    const now = Date.parse('2026-11-20T00:00:00Z');
    const jwt = await vapidJwt('https://fcm.googleapis.com', keys.subject, keys.privateKey, now);
    const [h, c, s] = jwt.split('.');
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(h!)))).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(c!)))).toEqual({ aud: 'https://fcm.googleapis.com', exp: now / 1000 + 12 * 3600, sub: 'mailto:ops@example.com' });
    const signature = b64urlDecode(s!);
    expect(signature.length).toBe(64);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, new Uint8Array(signature), new TextEncoder().encode(`${h}.${c}`));
    expect(ok).toBe(true);
  });

  it('accepts the private key as JWK JSON too, and is off when a key is missing', async () => {
    const { jwk, raw } = await vapidEnv();
    const env = testEnv({ VAPID_PUBLIC_KEY: b64urlEncode(raw), VAPID_PRIVATE_KEY: JSON.stringify(jwk), VAPID_SUBJECT: 'https://rt.test' });
    expect(await vapidKeys(env)).not.toBeNull();
    expect(await vapidKeys(testEnv())).toBeNull();
  });
  it('refuses a private key that does not match the public key, without leaking either', async () => {
    const { raw } = await vapidEnv();
    const { jwk: other } = await vapidEnv();
    const env = testEnv({ VAPID_PUBLIC_KEY: b64urlEncode(raw), VAPID_PRIVATE_KEY: other.d!, VAPID_SUBJECT: 'mailto:ops@example.com' });
    await expect(vapidKeys(env)).rejects.toThrow(/VAPID_PRIVATE_KEY .*(matching|belong)/);
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((line: string) => { logged.push(line); });
    await expect(configuredVapidKeys(env)).rejects.toMatchObject({ status: 503, code: 'PUSH_CONFIG' });
    spy.mockRestore();
    expect(logged.join()).toContain('push_config_invalid');
    expect(logged.join()).not.toContain(other.d!);
    await expect(vapidKeys(testEnv({ VAPID_PUBLIC_KEY: 'AAAA', VAPID_PRIVATE_KEY: other.d!, VAPID_SUBJECT: 'x' }))).rejects.toThrow(/VAPID_PUBLIC_KEY/);
  });
});

describe('subscriptions', () => {
  it('accepts a browser push service over https with well-formed keys', async () => {
    const keys = await browserKeys();
    expect(parseSubscription({ endpoint: FCM, keys })).toEqual({ endpoint: FCM, ...keys });
    expect(parseSubscription({ endpoint: 'https://web.push.apple.com/QGx', keys }).endpoint).toContain('apple');
  });

  it('refuses http, unknown hosts, long endpoints and malformed keys', async () => {
    const keys = await browserKeys();
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com:8443/x', `${FCM}/${'a'.repeat(1100)}`, '', 'nope']) {
      expect(() => parseSubscription({ endpoint, keys }), endpoint).toThrow();
    }
    expect(() => parseSubscription({ endpoint: FCM, keys: { ...keys, auth: 'short' } })).toThrow(/auth/);
    expect(() => parseSubscription({ endpoint: FCM, keys: { ...keys, p256dh: keys.auth } })).toThrow(/p256dh/);
    expect(() => parseSubscription({ endpoint: FCM })).toThrow();
  });

  it('refuses the coding agent, and unsubscribe only removes the caller own row', async () => {
    const env = testEnv();
    const keys = await browserKeys();
    await expect(subscribe(ctxOf(env, AGENT), { endpoint: FCM, keys })).rejects.toMatchObject({ status: 403 });
    await subscribe(ctxOf(env, PARTNER), { endpoint: FCM, keys });
    expect(await unsubscribe(ctxOf(env, OTHER_PARTNER), { endpoint: FCM })).toEqual({ removed: 0 });
    expect(await unsubscribe(ctxOf(env, PARTNER), { endpoint: FCM })).toEqual({ removed: 1 });
  });
});

describe('test push', () => {
  it('goes only to the caller own browsers, signed and encrypted, and deletes a gone subscription', async () => {
    const { env } = await vapidEnv();
    const keys = await browserKeys();
    await subscribe(ctxOf(env, PARTNER), { endpoint: `${FCM}/mine-1`, keys });
    await subscribe(ctxOf(env, PARTNER), { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/mine-2', keys });
    await subscribe(ctxOf(env, OTHER_PARTNER), { endpoint: `${FCM}/theirs`, keys });
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: url.includes('mozilla') ? 410 : 201 });
    };
    expect(await sendTestPush(ctxOf(env, PARTNER), fetcher)).toEqual({ sent: 1, removed: 1, failed: 0 });
    expect(calls.map((c) => c.url).sort()).toEqual([`${FCM}/mine-1`, 'https://updates.push.services.mozilla.com/wpush/v2/mine-2']);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['Content-Encoding']).toBe('aes128gcm');
    expect(headers.TTL).toBe('86400');
    expect(headers.Authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
    const rows = await env.DB.prepare('SELECT endpoint, last_ok_at FROM push_subscriptions ORDER BY id').all<{ endpoint: string; last_ok_at: string }>();
    expect(rows.results.map((r) => r.endpoint)).toEqual([`${FCM}/mine-1`, `${FCM}/theirs`]);
    expect(rows.results[0]!.last_ok_at).not.toBe('');
    expect(rows.results[1]!.last_ok_at).toBe('');
  });

  it('counts a failing push service without deleting the row', async () => {
    const { env } = await vapidEnv();
    await subscribe(ctxOf(env, PARTNER), { endpoint: FCM, keys: await browserKeys() });
    expect(await sendTestPush(ctxOf(env, PARTNER), async () => new Response('busy', { status: 503 }))).toEqual({ sent: 0, removed: 0, failed: 1 });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').first<{ n: number }>())!.n).toBe(1);
  });

  it('is refused when push is not configured or the caller has no browser', async () => {
    const env = testEnv();
    await expect(sendTestPush(ctxOf(env, PARTNER), async () => new Response(null, { status: 201 }))).rejects.toMatchObject({ status: 503 });
    const { env: on } = await vapidEnv();
    await expect(sendTestPush(ctxOf(on, PARTNER), async () => new Response(null, { status: 201 }))).rejects.toMatchObject({ status: 400 });
  });
});

describe('owner decision push', () => {
  it('rings only active owner browsers, high urgency, one tag per request', async () => {
    const { env } = await vapidEnv();
    const keys = await browserKeys();
    await env.DB.prepare("INSERT OR IGNORE INTO users (email, name, org, role, active, created_at) VALUES (?, 'Chủ', 'sr', 'owner', 1, ?)").bind(OWNER.id, '2026-11-23').run();
    const project = await env.DB.prepare('SELECT id FROM projects LIMIT 1').first<{ id: number }>();
    const made = await env.DB.prepare("INSERT INTO requests (project_id, type, priority, description, title, status, requester_name, requester_email, created_at, updated_at) VALUES (?, 'change', 'normal', '', 'Duyệt giá', 'submitted', 'An', 'an@acme.example', '2026-11-23', '2026-11-23') RETURNING id").bind(project!.id).first<{ id: number }>();
    await subscribe(ctxOf(env, OWNER), { endpoint: `${FCM}/owner`, keys });
    await subscribe(ctxOf(env, PARTNER), { endpoint: `${FCM}/partner`, keys });
    const calls: { url: string; init: RequestInit }[] = [];
    await pushOwners(env, made!.id, 'chờ quyết định', async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 201 }); });
    expect(calls.map((c) => c.url)).toEqual([`${FCM}/owner`]);
    expect((calls[0]!.init.headers as Record<string, string>).Urgency).toBe('high');
  });

  it('does nothing when push is not configured', async () => {
    const env = testEnv();
    await expect(pushOwners(env, 1, 'x', async () => { throw new Error('must not send'); })).resolves.toBeUndefined();
  });
});
