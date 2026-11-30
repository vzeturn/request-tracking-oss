import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { callInspectTool } from '../src/mcp/inspect';
import { pagePath, type PageCapture } from '../src/services/pageShot';
import { evidenceKeys, getBundle, getBundleSbom } from '../src/services/evidenceBundle';
import { deliveryPredicate, sealDelivery, shippedRefs } from '../src/services/evidenceDelivery';
import { SLSA_PROVENANCE, ingestDeployEvidence } from '../src/services/evidenceDeploy';
import { decodePayload, loadSigner, pae, signStatement, toBase64, verifyEnvelope, type DsseEnvelope } from '../src/services/evidenceSign';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0517: signed evidence bundles for every deploy and every delivery. */

async function signingKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  return JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
}

type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { all: (...p: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;

const SHA = (n: number): string => n.toString(16).padStart(40, 'a');
const SBOM = { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ type: 'library', name: 'hono', version: '4.13.18', purl: 'pkg:npm/hono@4.13.18' }] };

function deployBody(commit: string, commits: Array<{ sha: string; subject: string }>, extra: Record<string, unknown> = {}) {
  return {
    project_id: 'pad-order', repository: 'https://github.com/example-org/request-tracking', commit_sha: commit, dirty: false,
    worker: { name: 'rt', version_id: 'v-1', sha256: 'b'.repeat(64) },
    build: { command: 'pnpm deploy', builder: 'imac', started_at: '2026-11-21T10:00:00.000Z', finished_at: '2026-11-21T10:03:00.000Z', tools: { node: 'v24' } },
    lockfile_sha256: 'c'.repeat(64), bootstrap_sha256: 'd'.repeat(64),
    tests: { command: 'pnpm test', passed: 900, failed: 0 }, audit: { critical: 0, high: 0, moderate: 5, low: 1 },
    commits, sbom: SBOM, ...extra,
  };
}

describe('evidence signing', () => {
  it('signs a DSSE envelope over the PAE and rejects a changed payload', async () => {
    const env = testEnv({ EVIDENCE_SIGNING_KEY: await signingKey() });
    const signer = (await loadSigner(env))!;
    expect(signer.keyId).toMatch(/^rt-evidence-[0-9a-f]{16}$/);
    const signed = await signStatement(signer, { hello: 'world' });
    expect(await verifyEnvelope(signed.envelope, signer.publicJwk)).toBe(true);
    expect(decodePayload(signed.envelope)).toEqual({ hello: 'world' });
    const forged: DsseEnvelope = { ...signed.envelope, payload: toBase64(new TextEncoder().encode('{"hello":"mars"}')) };
    expect(await verifyEnvelope(forged, signer.publicJwk)).toBe(false);
    expect(new TextDecoder().decode(pae('t/x', new TextEncoder().encode('ab')))).toBe('DSSEv1 3 t/x 2 ab');
    expect((await evidenceKeys(env)).keys).toEqual([signer.publicJwk]);
  });

  it('is off without a key and refuses a key that is not an Ed25519 private JWK', async () => {
    expect(await loadSigner(testEnv())).toBeNull();
    await expect(loadSigner(testEnv({ EVIDENCE_SIGNING_KEY: '{"kty":"RSA"}' }))).rejects.toThrow(/Ed25519/);
  });
});

describe('deploy provenance', () => {
  it('signs SLSA provenance with the SBOM, links the requests shipped since the previous deploy', async () => {
    const env = testEnv({ EVIDENCE_SIGNING_KEY: await signingKey() });
    const a = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const b = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Yêu cầu thứ hai của đối tác' });
    const other = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: 'site-backup', title: 'Việc của dự án khác' });
    const code = (id: number) => `RT-${String(id).padStart(4, '0')}`;

    const first = await ingestDeployEvidence(env, deployBody(SHA(1), [{ sha: SHA(1), subject: `feat: thing (${code(a.id)})` }]));
    expect(first.linked).toEqual([code(a.id)]);

    const second = await ingestDeployEvidence(env, deployBody(SHA(3), [
      { sha: SHA(3), subject: `fix: b (${code(b.id)}) and ${code(other.id)}` },
      { sha: SHA(1), subject: `feat: thing (${code(a.id)})` },
    ]));
    // Only commits after the previous deploy, only requests of this project.
    expect(second.linked).toEqual([code(b.id)]);

    const view = await getBundle(ctxOf(env, PARTNER), second.id);
    expect(view.verified).toBe(true);
    expect(view.kind).toBe('deploy');
    const statement = view.statement as { predicateType: string; subject: unknown[]; predicate: { runDetails: { byproducts: Array<{ name: string; digest?: { sha256: string } }> } } };
    expect(statement.predicateType).toBe(SLSA_PROVENANCE);
    expect(statement.subject).toEqual([{ name: 'worker:rt', digest: { sha256: 'b'.repeat(64) } }]);
    const sbom = await getBundleSbom(ctxOf(env, PARTNER), second.id);
    expect(JSON.parse(sbom)).toEqual(SBOM);
    const sbomDigest = statement.predicate.runDetails.byproducts.find((p) => p.name === 'sbom.cdx.json')!.digest!.sha256;
    const actual = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sbom)))].map((x) => x.toString(16).padStart(2, '0')).join('');
    expect(sbomDigest).toBe(actual);

    const events = raw(env).prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'evidence_signed'").all(b.id) as Array<{ detail: string }>;
    expect(events[0]!.detail).toContain(`https://rt.test/evidence/${second.id}`);
  });

  it('refuses a malformed body and hides another organisation\'s bundle', async () => {
    const env = testEnv({ EVIDENCE_SIGNING_KEY: await signingKey() });
    await expect(ingestDeployEvidence(env, { ...deployBody(SHA(1), []), commit_sha: 'nope' })).rejects.toMatchObject({ status: 400 });
    await expect(ingestDeployEvidence(env, deployBody(SHA(1), [], { project_id: 'ghost' }))).rejects.toMatchObject({ status: 400 });
    const own = await ingestDeployEvidence(env, deployBody(SHA(1), [], { project_id: 'site-backup' }));
    await expect(getBundle(ctxOf(env, PARTNER), own.id)).rejects.toMatchObject({ status: 404 });
    expect((await getBundle(ctxOf(env, OWNER), own.id)).verified).toBe(true);
  });
});

describe('delivery bundle', () => {
  it('seals what was delivered: text, tests, shipped commits, latest deploy, file hashes and the trace', async () => {
    const env = testEnv({ EVIDENCE_SIGNING_KEY: await signingKey() });
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), made.id, 'approve', {});
    await act(ctxOf(env, AGENT), made.id, 'start', {});
    const deploy = await ingestDeployEvidence(env, deployBody(SHA(7), []));
    await env.FILES.put('k/after', new Uint8Array([1, 2, 3]).buffer as ArrayBuffer);
    raw(env).exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
      VALUES ('00000000-0000-4000-8000-0000000000ab', ${made.id}, NULL, 0, 'sau.png', 'image/png', 3, 'k/after', '${AGENT.id}', '2026-11-21T10:00:00.000Z')`);
    await act(ctxOf(env, AGENT), made.id, 'deliver', {
      solution: 'Đã thêm phiếu món, commit 3f9c2ab1d.', result: 'PR https://github.com/example-org/acme-pad-order/pull/42 đã merge.',
      partner_check: 'In thử một order 3 món.', tests: { command: 'pnpm test test/print.test.ts', passed: 8, failed: 0 },
    });
    const sealed = (await sealDelivery(ctxOf(env, AGENT), made.id))!;
    const view = await getBundle(ctxOf(env, PARTNER), sealed.id);
    expect(view.verified).toBe(true);
    expect(view.requests.map((r) => r.id)).toEqual([made.id]);
    const statement = view.statement as { predicateType: string; predicate: Record<string, unknown> };
    expect(statement.predicateType).toBe(deliveryPredicate(env));
    expect(statement.predicateType).toBe('https://rt.test/evidence/delivery/v1');
    expect(statement.predicate.shipped).toEqual({ commits: ['3f9c2ab1d'], pull_requests: ['https://github.com/example-org/acme-pad-order/pull/42'] });
    expect(statement.predicate.tests).toEqual({ command: 'pnpm test test/print.test.ts', passed: 8, failed: 0 });
    expect((statement.predicate.deploy as { id: string }).id).toBe(deploy.id);
    expect(statement.predicate.files).toEqual([expect.objectContaining({ filename: 'sau.png', sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' })]);
    expect((statement.predicate.trace as Array<{ kind: string }>).map((e) => e.kind)).toContain('action:deliver');
  });

  it('never fails the delivery: without a key it skips, a broken key leaves a note', async () => {
    const env = testEnv({ EVIDENCE_SIGNING_KEY: '{"kty":"OKP","crv":"Ed25519"}' });
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect(await sealDelivery(ctxOf(env, AGENT), made.id)).toBeNull();
    const notes = raw(env).prepare("SELECT kind FROM events WHERE request_id = ? AND kind = 'evidence_failed'").all(made.id);
    expect(notes).toHaveLength(1);
    expect(await sealDelivery(ctxOf(testEnv(), AGENT), made.id)).toBeNull();
  });

  it('reads commit SHAs and PR links but not plain numbers or words', () => {
    expect(shippedRefs('commit abc1234 và 1234567 và deadbeef, PR https://github.com/o/r/pull/7')).toEqual({ commits: ['abc1234'], pull_requests: ['https://github.com/o/r/pull/7'] });
  });
});

describe('cloud brief pins the bootstrap script (RT-0517)', () => {
  it('hashes the served bootstrap.sh and makes the session check it before running', async () => {
    const { bootstrapSha256, bootstrapStep } = await import('../src/services/cloudBrief');
    const script = '#!/bin/bash\necho hi\n';
    const env = testEnv({ ASSETS: { fetch: async () => new Response(script) } as unknown as Env['ASSETS'] });
    const sha = (await bootstrapSha256(env))!;
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(bootstrapStep('https://rt.test', sha)).toContain(`echo "${sha}  /tmp/rt-bootstrap.sh" | sha256sum -c - && bash /tmp/rt-bootstrap.sh`);
    expect(await bootstrapSha256(testEnv({ ASSETS: { fetch: async () => new Response('', { status: 404 }) } as unknown as Env['ASSETS'] }))).toBeUndefined();
    expect(bootstrapStep('https://rt.test', undefined)).toContain('-o /tmp/rt-bootstrap.sh && bash /tmp/rt-bootstrap.sh');
  });
});

describe('page_screenshot of the evidence page (RT-0517)', () => {
  const exec = { waitUntil: (work: Promise<unknown>) => { void work.catch(() => undefined); }, passThroughOnException() {} };
  const get = (env: Env, path: string, jar: string) =>
    (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`https://rt.test${path}`, { headers: { Cookie: jar } }), env, exec);

  it('opens /evidence/:id; the capture session reads only bundles linked to its request', async () => {
    expect(pagePath('evidence', 7, { bundle: 'abc' })).toBe('/evidence/abc');
    const env = testEnv({ EVIDENCE_SIGNING_KEY: await signingKey() });
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const code = `RT-${String(own.id).padStart(4, '0')}`;
    const linked = await ingestDeployEvidence(env, deployBody(SHA(1), [], { requests: [code] }));
    const other = await ingestDeployEvidence(env, deployBody(SHA(2), []));
    const seen: Record<string, unknown> = {};
    const capture: PageCapture = async (url, cookie) => {
      const jar = `${cookie.name}=${cookie.value}`;
      seen.url = url;
      seen.linked = (await get(env, `/api/evidence/${linked.id}`, jar)).status;
      seen.sbom = (await get(env, `/api/evidence/${linked.id}/sbom`, jar)).status;
      seen.other = (await get(env, `/api/evidence/${other.id}`, jar)).status;
      return { png: new Uint8Array([0x89, 0x50]), seen: { path: '', headings: [], choices: [], buttons: [], rows: [], notes: [], text: '' } };
    };
    await callInspectTool(env, 'page_screenshot', { id: code, role: 'partner', page: 'evidence', bundle: linked.id }, undefined, undefined, capture);
    expect(seen).toEqual({ url: `https://rt.test/evidence/${linked.id}`, linked: 200, sbom: 200, other: 403 });
    const bad = await callInspectTool(env, 'page_screenshot', { id: code, role: 'partner', page: 'evidence', bundle: 'x' }, undefined, undefined, capture);
    expect(JSON.stringify(bad)).toContain('INVALID');
  });
});
