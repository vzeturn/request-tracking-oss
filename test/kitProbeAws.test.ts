import { describe, expect, it } from 'vitest';
import { kindOf, renewStrategyOf } from '../src/services/kitExpiry';
import { probeAws, signStsRequest } from '../src/services/kitProbes';
import type { Fetcher } from '../src/services/flyMint';

const NOW = new Date('2026-11-25T12:00:00Z');

describe('AWS key probe', () => {
  it('signs the STS request with SigV4 (scope, signed headers, 64-hex signature) and never sends the secret', async () => {
    const headers = await signStsRequest('AKIDEXAMPLE', 'sekret', 'Action=GetCallerIdentity&Version=2011-06-15', NOW);
    expect(headers['x-amz-date']).toBe('20261125T120000Z');
    expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261125\/us-east-1\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(JSON.stringify(headers)).not.toContain('sekret');
  });
  it('tells a revoked pair from an unreadable answer', async () => {
    const seen: string[] = [];
    const ok: Fetcher = async (url, init) => { seen.push(`${url} ${String(init?.method)}`); return new Response('<GetCallerIdentityResponse/>', { status: 200 }); };
    expect(await probeAws('AKID', 's', ok, NOW)).toEqual({ status: 'ok', expiresMs: null });
    expect(seen).toEqual(['https://sts.amazonaws.com/ POST']);
    const dead: Fetcher = async () => new Response('<Code>InvalidClientTokenId</Code>', { status: 403 });
    expect((await probeAws('AKID', 's', dead, NOW)).status).toBe('revoked');
    const denied: Fetcher = async () => new Response('<Code>AccessDenied</Code>', { status: 403 });
    expect((await probeAws('AKID', 's', denied, NOW)).status).toBe('unknown');
    const down: Fetcher = async () => { throw new Error('offline'); };
    expect((await probeAws('AKID', 's', down, NOW)).status).toBe('unknown');
  });
  it('classifies AWS kit names', () => {
    expect(kindOf('AWS_ACCESS_KEY_ID')).toBe('aws_key');
    expect(kindOf('AWS_SECRET_ACCESS_KEY_BACKUP')).toBe('aws_key');
    expect(renewStrategyOf('aws_key')).toBe('capability');
  });
});
