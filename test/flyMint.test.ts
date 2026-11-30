import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { requestCapabilities } from '../src/services/capabilityNeeds';
import { pullCloudKit, setCloudKit } from '../src/services/cloudPass';
import { watcherCheckin } from '../src/services/fleet';
import { addCaveat, attenuate, decodeHeader, deployCaveat, encUint, flyAppOf, mintDeployToken, skip, type Fetcher } from '../src/services/flyMint';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { releaseOwnerWaits } from '../src/services/ownerWaits';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

/** RT-0485: the hub cuts a per-app Fly deploy token from an org token, as `flyctl tokens attenuate` does. */

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const str = (s: string) => [0xa0 | s.length, ...Buffer.from(s)];

/** A synthetic macaroon [nonce[kid, rnd, proof], location, caveats, tail] with a known tail key. */
function macaroon(location: string, tail: Uint8Array, proof = false): Uint8Array {
  const nonce = [0x93, 0xc4, 8, ...new Array(8).fill(1), 0xc4, 16, ...new Array(16).fill(2), proof ? 0xc3 : 0xc2];
  const caveats = [0x92, 4, 0x92, 0xce, 0x00, 0x1b, 0x47, 0x88, 0x1f]; // Organization{1787784, rwcdC}
  return Uint8Array.from([0x94, ...nonce, ...str(location), ...caveats, 0xc4, 32, ...tail]);
}

const header = (...parts: Uint8Array[]) => `FlyV1 ${parts.map((p) => `fm2_${Buffer.from(p).toString('base64')}`).join(',')}`;
const TAIL = new Uint8Array(32).fill(9);
const ORG_TOKEN = header(macaroon('https://api.fly.io/v1', TAIL), macaroon('https://api.fly.io/aaa/v1', new Uint8Array(32).fill(5)));

const flyApi = (apps: Record<string, number>): { fetcher: Fetcher; calls: string[] } => {
  const calls: string[] = [];
  const fetcher: Fetcher = async (_url, init) => {
    const name = (JSON.parse(String(init?.body)) as { variables: { name: string } }).variables.name;
    calls.push(name);
    const id = apps[name];
    return Response.json(id ? { data: { app: { internalNumericId: id } } } : { data: { app: null }, errors: [{ message: 'Could not find App' }] });
  };
  return { fetcher, calls };
};

describe('deploy caveat', () => {
  it('encodes exactly the caveat of a real Fly deploy token (from flyctl tokens debug)', () => {
    // IfPresent{ifs: [Apps{30467316: rwcdC}, FeatureSet{builder, wg: rwcdC}], else: r}, as flyctl attenuate wrote it.
    expect(hex(deployCaveat(30467316))).toBe('0d9294039181ce01d0e4f41f059182a76275696c6465721fa277671f01');
  });

  it('writes the smallest uint form, as Go msgpack does', () => {
    expect(encUint(5)).toEqual([5]);
    expect(encUint(200)).toEqual([0xcc, 200]);
    expect(encUint(40_000)).toEqual([0xcd, 0x9c, 0x40]);
    expect(encUint(2 ** 33)).toEqual([0xcf, 0, 0, 0, 2, 0, 0, 0, 0]);
  });

  it('maps a kit name to its app', () => {
    expect(flyAppOf('FLY_API_TOKEN_APP_ARRIVAL')).toBe('app-arrival');
    expect(flyAppOf('FLY_API_TOKEN')).toBeNull();
    expect(flyAppOf('FLY_ORG_TOKEN')).toBeNull();
  });
});

describe('attenuate', () => {
  it('appends the caveat and chains the tail: HMAC-SHA256(old tail, msgpack CaveatSet)', async () => {
    const mac = macaroon('https://api.fly.io/v1', TAIL);
    const caveat = deployCaveat(42);
    const out = await addCaveat(mac, caveat);
    const want = createHmac('sha256', Buffer.from(TAIL)).update(Buffer.from([0x92, ...caveat])).digest();
    expect(hex(out.subarray(out.length - 32))).toBe(want.toString('hex'));
    expect(skip(out, 0)).toBe(out.length);
    // Caveat count 2 -> 4, old caveats kept, new one last before the tail.
    expect(hex(out)).toContain(`94${'0492ce001b47881f'}${hex(caveat)}c420`);
  });

  it('narrows only the permission macaroon and keeps the discharge as it is', async () => {
    const parts = decodeHeader(await attenuate(ORG_TOKEN, deployCaveat(42)));
    const before = decodeHeader(ORG_TOKEN);
    expect(parts).toHaveLength(2);
    expect(hex(parts[1]!)).toBe(hex(before[1]!));
    expect(parts[0]!.length).toBe(before[0]!.length + deployCaveat(42).length);
  });

  it('refuses a proof macaroon and a token with no permission part', async () => {
    await expect(addCaveat(macaroon('https://api.fly.io/v1', TAIL, true), deployCaveat(1))).rejects.toThrow(/proof/);
    await expect(attenuate(header(macaroon('https://api.fly.io/aaa/v1', TAIL)), deployCaveat(1))).rejects.toThrow(/permission/);
    expect(() => decodeHeader('FlyV1 abc')).toThrow(/macaroon/);
  });

  it('tries each org token until one organization holds the app', async () => {
    const { fetcher, calls } = flyApi({ 'app-arrival': 30467316 });
    expect(await mintDeployToken([ORG_TOKEN], 'no-such-app', fetcher)).toBeNull();
    const token = await mintDeployToken([ORG_TOKEN], 'app-arrival', fetcher);
    expect(token).toMatch(/^FlyV1 fm2_/);
    expect(calls).toEqual(['no-such-app', 'app-arrival']);
  });
});

describe('request_capability FLY_API_TOKEN_<APP>', () => {
  const VAULT = { OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never;

  it('is minted from a kit FLY_ORG_TOKEN at once and the request goes on, iMac off', async () => {
    const env = testEnv(VAULT);
    await watcherCheckin(env, { machine: 'imac', offline: true });
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await setCloudKit(agent, 'site-backup', { FLY_ORG_TOKEN: ORG_TOKEN });
    const { fetcher } = flyApi({ 'app-padorder-demo': 777 });
    const asked = await requestCapabilities(agent, made.id, [{ kind: 'secret', name: 'FLY_API_TOKEN_APP_PADORDER_DEMO', why: 'Deploy lần đầu' }], fetcher);
    expect(asked).toMatchObject({ open: [], waiting_on: '' });
    expect(asked.supplied.FLY_API_TOKEN_APP_PADORDER_DEMO).toContain('app-padorder-demo');
    const kit = await pullCloudKit(ctxOf(env, OWNER), 'pad-order');
    expect(await attenuate(ORG_TOKEN, deployCaveat(777))).toBe(kit.secrets.FLY_API_TOKEN_APP_PADORDER_DEMO);
    const request = await getRequest(agent, made.id);
    expect(request.waiting_on).toBe('');
    expect(JSON.stringify(request)).not.toContain('fm2_');
  });

  it('mints a fresh token even when the kit already holds a (revoked) value of that name (RT-1068)', async () => {
    const env = testEnv(VAULT);
    await watcherCheckin(env, { machine: 'imac', offline: true });
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await setCloudKit(agent, 'pad-order', { FLY_API_TOKEN_APP_PADORDER_DEMO: 'FlyV1 fm2_dead' });
    await setCloudKit(agent, 'site-backup', { FLY_ORG_TOKEN: ORG_TOKEN, FLY_API_TOKEN_APP_PADORDER_DEMO: 'FlyV1 fm2_dead' });
    const asked = await requestCapabilities(agent, made.id, [{ kind: 'secret', name: 'FLY_API_TOKEN_APP_PADORDER_DEMO', why: 'Token cũ bị thu hồi' }], flyApi({ 'app-padorder-demo': 777 }).fetcher);
    expect(asked.waiting_on).toBe('');
    expect(asked.supplied.FLY_API_TOKEN_APP_PADORDER_DEMO).toContain('FLY_ORG_TOKEN');
    const kit = await pullCloudKit(ctxOf(env, OWNER), 'pad-order');
    expect(kit.secrets.FLY_API_TOKEN_APP_PADORDER_DEMO).toBe(await attenuate(ORG_TOKEN, deployCaveat(777)));
  });

  it('answers an owner wait "Cấp token mới?" by minting the token itself (RT-1068)', async () => {
    const env = testEnv(VAULT);
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await setCloudKit(agent, 'site-backup', { FLY_ORG_TOKEN: ORG_TOKEN });
    await env.DB.prepare("UPDATE requests SET waiting_on = 'owner', waiting_note = ?, waiting_options = ? WHERE id = ?")
      .bind('Token Fly của app-padorder-demo bị thu hồi nên không đọc được log. Cấp token mới?', JSON.stringify(['Đã cấp token Fly mới', 'Đóng cảnh báo']), made.id).run();
    expect(await releaseOwnerWaits(agent, Date.now(), flyApi({ 'app-padorder-demo': 777 }).fetcher)).toBe(1);
    const request = await getRequest(agent, made.id);
    expect(request.waiting_on).toBe('scheduled');
    expect(request.waiting_note).toContain('FLY_API_TOKEN_APP_PADORDER_DEMO');
    const kit = await pullCloudKit(ctxOf(env, OWNER), String(request.project_id));
    expect(kit.secrets.FLY_API_TOKEN_APP_PADORDER_DEMO).toBe(await attenuate(ORG_TOKEN, deployCaveat(777)));
    expect(JSON.stringify(request)).not.toContain('fm2_');
  });

  it('waits on the hub, never the owner, when no org holds the app (RT-0781)', async () => {
    const env = testEnv(VAULT);
    await watcherCheckin(env, { machine: 'imac', offline: true });
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await setCloudKit(agent, 'site-backup', { FLY_ORG_TOKEN: ORG_TOKEN });
    const asked = await requestCapabilities(agent, made.id, [{ kind: 'secret', name: 'FLY_API_TOKEN_OTHER_APP', why: 'Deploy app khác' }], flyApi({}).fetcher);
    expect(asked.waiting_on).toBe('hub');
  });
});
