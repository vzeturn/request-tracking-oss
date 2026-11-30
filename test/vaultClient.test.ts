import { describe, expect, it } from 'vitest';
import { VaultClient, VaultError } from '../src/services/vaultClient';

// RT-0653 slice 2: VaultClient.remove deletes kv/metadata/<path> (every version); already gone is fine.

function fetcherAnswering(status: number, seen: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(`${request.method} ${new URL(request.url).pathname} ${request.headers.get('x-vault-token')}`);
    return new Response(status === 204 ? null : '{"errors":["permission denied"]}', { status });
  }) as typeof fetch;
}

describe('VaultClient.remove', () => {
  it('sends DELETE kv/metadata/<path> with the token and accepts 204 and 200', async () => {
    const seen: string[] = [];
    await new VaultClient('https://vault.test/', fetcherAnswering(204, seen)).remove('tok-1', 'projects/pad-order/kit');
    expect(seen).toEqual(['DELETE /v1/kv/metadata/projects/pad-order/kit tok-1']);
    await expect(new VaultClient('https://vault.test', fetcherAnswering(200)).remove('tok-1', 'projects/x/kit')).resolves.toBeUndefined();
  });

  it('treats 404 (already gone) as done', async () => {
    await expect(new VaultClient('https://vault.test', fetcherAnswering(404)).remove('tok-1', 'projects/x/kit')).resolves.toBeUndefined();
  });

  it('reports 403 and 5xx as VaultError with path and status, never the token', async () => {
    for (const status of [403, 503]) {
      const error = await new VaultClient('https://vault.test', fetcherAnswering(status)).remove('tok-secret-9', 'projects/x/kit')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(VaultError);
      expect((error as VaultError).status).toBe(status);
      expect(String(error)).toContain('kv/metadata/projects/x/kit');
      expect(String(error)).not.toContain('tok-secret-9');
    }
  });

  it('refuses a bad path before calling Vault, and reports a network failure as status 0', async () => {
    const seen: string[] = [];
    await expect(new VaultClient('https://vault.test', fetcherAnswering(204, seen)).remove('t', '../sys/x')).rejects.toThrow(/bad kv path/);
    expect(seen).toEqual([]);
    const down = (async () => { throw new TypeError('connection refused'); }) as typeof fetch;
    await expect(new VaultClient('https://vault.test', down).remove('t', 'projects/x/kit')).rejects.toMatchObject({ status: 0 });
  });
});

// RT-0668: the AppRole secret-id calls the rotation needs, made with the hub-admin token.

function fetcherReplying(status: number, body: unknown, seen: Array<{ line: string; body: unknown }> = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push({ line: `${request.method} ${new URL(request.url).pathname} ${request.headers.get('x-vault-token')}`, body: await request.json() });
    return body === null ? new Response(null, { status }) : Response.json(body, { status });
  }) as typeof fetch;
}

describe('VaultClient secret ids', () => {
  it('creates a secret id with metadata as a JSON string and returns id, accessor and TTL', async () => {
    const seen: Array<{ line: string; body: unknown }> = [];
    const created = await new VaultClient('https://vault.test', fetcherReplying(200, {
      data: { secret_id: 'sid-new-1', secret_id_accessor: 'acc-new-1', secret_id_ttl: 7_776_000 },
    }, seen)).createSecretId('tok-admin', 'hub-ai', { by: 'rt-hub', reason: 'expiring' });
    expect(created).toEqual({ secretId: 'sid-new-1', accessor: 'acc-new-1', ttlSeconds: 7_776_000 });
    expect(seen).toEqual([{
      line: 'POST /v1/auth/approle/role/hub-ai/secret-id tok-admin', body: { metadata: '{"by":"rt-hub","reason":"expiring"}' },
    }]);
  });

  it('looks up by id and by accessor; the zero expiry is null and nanosecond times parse', async () => {
    const seen: Array<{ line: string; body: unknown }> = [];
    const data = { secret_id_accessor: 'acc-1', expiration_time: '2026-12-01T10:00:00.123456789Z', creation_time: '2026-09-02T10:00:00.5+07:00' };
    const byId = await new VaultClient('https://vault.test', fetcherReplying(200, { data }, seen)).lookupSecretId('tok-admin', 'hub-ai', 'sid-old');
    expect(byId).toEqual({ accessor: 'acc-1', expiresMs: Date.parse('2026-12-01T10:00:00.123Z'), createdMs: Date.parse('2026-09-02T03:00:00.500Z') });
    const none = { ...data, expiration_time: '0001-01-01T00:00:00Z' };
    const byAccessor = await new VaultClient('https://vault.test', fetcherReplying(200, { data: none }, seen)).lookupAccessor('tok-admin', 'hub-kit-writer', 'acc-1');
    expect(byAccessor?.expiresMs).toBeNull();
    expect(seen.map((s) => s.line)).toEqual([
      'POST /v1/auth/approle/role/hub-ai/secret-id/lookup tok-admin',
      'POST /v1/auth/approle/role/hub-kit-writer/secret-id-accessor/lookup tok-admin',
    ]);
    expect(seen.map((s) => s.body)).toEqual([{ secret_id: 'sid-old' }, { secret_id_accessor: 'acc-1' }]);
  });

  it('answers null for an unknown id (204 or 404) and destroys by accessor', async () => {
    expect(await new VaultClient('https://vault.test', fetcherReplying(204, null)).lookupSecretId('t', 'hub-ai', 'sid-x')).toBeNull();
    expect(await new VaultClient('https://vault.test', fetcherReplying(404, { errors: [] })).lookupAccessor('t', 'hub-ai', 'acc-x')).toBeNull();
    const seen: Array<{ line: string; body: unknown }> = [];
    await new VaultClient('https://vault.test', fetcherReplying(204, null, seen)).destroyAccessor('tok-admin', 'hub-admin', 'acc-old');
    expect(seen).toEqual([{ line: 'POST /v1/auth/approle/role/hub-admin/secret-id-accessor/destroy tok-admin', body: { secret_id_accessor: 'acc-old' } }]);
  });

  it('revokes a token itself and reports a refusal without it', async () => {
    const seen: string[] = [];
    await new VaultClient('https://vault.test', fetcherAnswering(204, seen)).revokeSelf('tok-short-1');
    expect(seen).toEqual(['POST /v1/auth/token/revoke-self tok-short-1']);
    const error = await new VaultClient('https://vault.test', fetcherAnswering(403)).revokeSelf('tok-short-2').catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 403 });
    expect(String(error)).not.toContain('tok-short-2');
  });

  it('refuses a bad role name before calling Vault and reports failures without the id or the token', async () => {
    const seen: Array<{ line: string; body: unknown }> = [];
    const client = new VaultClient('https://vault.test', fetcherReplying(200, {}, seen));
    for (const role of ['../sys', 'Hub-AI', '', 'a'.repeat(65)]) {
      await expect(client.createSecretId('t', role)).rejects.toMatchObject({ status: -1 });
    }
    expect(seen).toEqual([]);
    const error = await new VaultClient('https://vault.test', fetcherReplying(403, { errors: ['permission denied'] }))
      .lookupSecretId('tok-secret-7', 'hub-ai', 'sid-secret-8').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VaultError);
    expect((error as VaultError).status).toBe(403);
    expect(String(error)).toContain('auth/approle/role/hub-ai/secret-id/lookup');
    expect(String(error)).not.toMatch(/tok-secret-7|sid-secret-8/);
    await expect(new VaultClient('https://vault.test', fetcherReplying(200, { data: {} })).createSecretId('t', 'hub-ai'))
      .rejects.toThrow(/no secret_id/);
  });
});
