import { describe, expect, it } from 'vitest';
import { deleteVerifier, listVerifiers, upsertVerifier } from '../src/services/verifiers';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

async function setup() {
  const env = testEnv();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, created_at) VALUES ('pad-order', 'PDA', 'sr', '', '', 1, '2026-01-01T00:00:00Z')",
  ).run();
  return env;
}
const ok = { partner_group: 3, name: 'inbox-probe', project: 'pad-order', invocation: 'http', target: 'https://probe.example.com/mail', evidence_kinds: ['log', 'image'] };

describe('verifier registry (RT-1050 slice A)', () => {
  it('upserts, lists by group, replaces and deletes', async () => {
    const env = await setup();
    const owner = ctxOf(env, OWNER);
    expect((await upsertVerifier(owner, ok)).created).toBe(true);
    await upsertVerifier(ctxOf(env, AGENT), { ...ok, partner_group: 8, name: 'mfa', invocation: 'mcp', target: 'access.check_login', evidence_kinds: ['hash'] });
    expect((await listVerifiers(owner, {})).verifiers).toHaveLength(2);
    const g3 = (await listVerifiers(owner, { partner_group: 3 })).verifiers;
    expect(g3).toMatchObject([{ name: 'inbox-probe', evidence_kinds: ['log', 'image'], group_label: 'email to inbox' }]);
    const again = await upsertVerifier(owner, { ...ok, invocation: 'dl-agent', target: 'mail-job' });
    expect(again.created).toBe(false);
    expect((await listVerifiers(owner, { partner_group: 3 })).verifiers[0]).toMatchObject({ invocation: 'dl-agent', target: 'mail-job' });
    expect(await deleteVerifier(owner, { partner_group: 3, name: 'inbox-probe' })).toEqual({ deleted: true });
    expect((await listVerifiers(owner, {})).verifiers).toHaveLength(1);
  });

  it('refuses invalid input', async () => {
    const env = await setup();
    const owner = ctxOf(env, OWNER);
    const bad: Record<string, unknown>[] = [
      { ...ok, invocation: 'ssh' },
      { ...ok, target: 'http://insecure.example.com' },
      { ...ok, target: 'not a url' },
      { ...ok, evidence_kinds: [] },
      { ...ok, evidence_kinds: ['video'] },
      { ...ok, name: '' },
      { ...ok, project: 'nope' },
    ];
    for (const input of bad) await expect(upsertVerifier(owner, input)).rejects.toMatchObject({ status: 400 });
    expect((await listVerifiers(owner, {})).verifiers).toHaveLength(0);
  });

  it('refuses an unknown group on every tool', async () => {
    const env = await setup();
    const owner = ctxOf(env, OWNER);
    for (const group of [0, 9, 1.5, 'x']) {
      await expect(upsertVerifier(owner, { ...ok, partner_group: group })).rejects.toMatchObject({ status: 400 });
      await expect(listVerifiers(owner, { partner_group: group })).rejects.toMatchObject({ status: 400 });
      await expect(deleteVerifier(owner, { partner_group: group, name: 'x' })).rejects.toMatchObject({ status: 400 });
    }
  });

  it('404s an unknown verifier and gates writes and reads from the partner', async () => {
    const env = await setup();
    await expect(deleteVerifier(ctxOf(env, OWNER), { partner_group: 2, name: 'ghost' })).rejects.toMatchObject({ status: 404 });
    const partner = ctxOf(env, PARTNER);
    await expect(upsertVerifier(partner, ok)).rejects.toMatchObject({ status: 403 });
    await expect(deleteVerifier(partner, { partner_group: 3, name: 'x' })).rejects.toMatchObject({ status: 403 });
    await expect(listVerifiers(partner, {})).rejects.toMatchObject({ status: 403 });
  });
  it('refuses a target that embeds credentials', async () => {
    const env = await setup();
    await expect(upsertVerifier(ctxOf(env, OWNER), { ...ok, target: 'https://u:p@probe.example.com/x' })).rejects.toThrow(/credentials/);
    await expect(upsertVerifier(ctxOf(env, OWNER), { ...ok, target: 'https://probe.example.com/x?token=abc' })).rejects.toThrow(/credentials/);
  });
});
