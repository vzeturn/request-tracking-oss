import { describe, expect, it } from 'vitest';
import { verificationMetrics } from '../src/services/verificationMetrics';
import { upsertVerifier } from '../src/services/verifiers';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const NOW = Date.parse('2026-11-24T12:00:00Z');
async function seed(env: ReturnType<typeof testEnv>, rows: Array<[number, string, string]>) {
  for (const [id, check, delivered] of rows) {
    await env.DB.prepare(
      "INSERT INTO requests (id, project_id, type, title, priority, description, requester_email, requester_name, status, partner_check, delivered_at, created_at, updated_at) VALUES (?, 'request-tracking', 'feature', 't', 'normal', 'd', 'a@b.c', 'A', 'delivered', ?, ?, ?, ?)",
    ).bind(id, check, delivered, delivered, delivered).run();
  }
}

describe('verification metrics (RT-1050 G)', () => {
  it('reports self-checkable share, closed-without-person share and escapes', async () => {
    const env = testEnv();
    await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, created_at) VALUES ('request-tracking', 'RT', 'sr', '', '', 1, '2026-01-01T00:00:00Z')").run();
    await upsertVerifier(ctxOf(env, OWNER), { partner_group: 1, name: 'printer', project: 'request-tracking', invocation: 'http', target: 'https://p.example.com', evidence_kinds: ['log'] });
    await seed(env, [
      [9001, 'In thử trên máy in bếp thật', '2026-11-20T00:00:00Z'],
      [9002, 'Kiểm tra email tới hộp thư', '2026-11-21T00:00:00Z'],
      [9003, '', '2026-11-22T00:00:00Z'],
      [9004, '', '2026-11-22T01:00:00Z'],
      [9005, '', '2026-09-01T00:00:00Z'],
    ]);
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'Chủ dự án', 'owner', 'action:reopen', 'x', '2026-11-23T00:00:00Z')").bind(9003).run();
    await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI (cloud)', 'agent', 'action:reopen', 'x', '2026-11-23T00:00:00Z')").bind(9003).run();
    const m = await verificationMetrics(ctxOf(env, AGENT), 30, NOW);
    expect(m).toMatchObject({ delivered: 4, with_partner_check: 2, self_checkable_pct: 50, closed_without_person_pct: 50, escaped_defects: 1 });
  });

  it('is null without data and refuses partners', async () => {
    const env = testEnv();
    expect(await verificationMetrics(ctxOf(env, OWNER), 30, NOW)).toMatchObject({ delivered: 0, self_checkable_pct: null, closed_without_person_pct: null, escaped_defects: 0 });
    await expect(verificationMetrics(ctxOf(env, PARTNER), 30, NOW)).rejects.toThrow();
  });
});
