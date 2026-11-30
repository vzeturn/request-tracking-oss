import { describe, expect, it } from 'vitest';
import { DEMO_TOOLS } from '../src/mcp/demoTools';
import { aiGrowth, recurringDefects, titleSimilarity } from '../src/services/aiGrowth';
import { CONFIG_KEY } from '../src/services/demoGrowthConfig';
import { setSetting } from '../src/services/settings';
import { OWNER, PARTNER, ctxOf, testEnv as bareEnv } from './d1';

const NOW = Date.parse('2026-11-27T05:00:00Z'); // Friday of 2026-W48 (Vietnam), the week starts 2026-11-22T17:00Z
type Env = ReturnType<typeof bareEnv>;

async function testEnv(): Promise<Env> {
  const env = bareEnv();
  for (const id of ['pad-order', 'sea-pms']) {
    await env.DB.prepare(`INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
      VALUES (?, ?, 'sr', '', '', NULL, 1, 10, '2026-01-01T00:00:00.000Z')`).bind(id, id).run();
  }
  return env;
}
interface Req { id: number; project?: string; type?: string; title?: string; status?: string; created: string; closed?: string | null; merged?: number | null }
async function req(env: Env, r: Req) {
  await env.DB.prepare(`INSERT INTO requests (id, project_id, type, title, priority, description, status, requester_email, requester_name, created_at, updated_at, closed_at, merged_into)
    VALUES (?, ?, ?, ?, 'normal', 'd', ?, 'a@b.c', 'A', ?, ?, ?, ?)`).bind(r.id, r.project ?? 'pad-order', r.type ?? 'feature', r.title ?? `Request ${r.id}`,
    r.status ?? 'accepted', r.created, r.closed ?? r.created, r.closed ?? null, r.merged ?? null).run();
}
async function event(env: Env, id: number, kind: string, actorKind: string, at: string) {
  await env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, ?, ?, '', ?)")
    .bind(id, actorKind === 'agent' ? 'agent:imac' : 'owner', actorKind, kind, at).run();
}
async function aiLog(env: Env, id: number, vnd: number) {
  await env.DB.prepare("INSERT INTO work_logs (request_id, project_id, month, kind, description, amount_vnd, created_by, created_at) VALUES (?, 'pad-order', '2026-11', 'ai', 'x', ?, 'agent:imac', '2026-11-24T00:00:00Z')")
    .bind(id, vnd).run();
}

async function seed(env: Env) {
  // W48: one clean AI finish, one AI finish reopened by a person after delivery, one finished by a person.
  await req(env, { id: 1, created: '2026-11-20T00:00:00Z', closed: '2026-11-25T03:00:00Z' });
  await event(env, 1, 'action:deliver', 'agent', '2026-11-24T03:00:00Z');
  await aiLog(env, 1, 100_000);
  await req(env, { id: 2, type: 'bug', title: 'Wrong total on bill split', created: '2026-11-20T00:00:00Z', closed: '2026-11-26T03:00:00Z' });
  await event(env, 2, 'action:deliver', 'agent', '2026-11-23T03:00:00Z');
  await event(env, 2, 'action:reopen', 'owner', '2026-11-24T03:00:00Z');
  await event(env, 2, 'action:deliver', 'agent', '2026-11-25T03:00:00Z');
  await aiLog(env, 2, 300_000);
  await req(env, { id: 3, project: 'sea-pms', created: '2026-11-20T00:00:00Z', closed: '2026-11-25T03:00:00Z' });
  await event(env, 3, 'action:deliver', 'owner', '2026-11-24T03:00:00Z');
  // W47: one clean AI finish.
  await req(env, { id: 4, created: '2026-11-10T00:00:00Z', closed: '2026-11-18T03:00:00Z' });
  await event(env, 4, 'action:deliver', 'agent', '2026-11-17T03:00:00Z');
  await aiLog(env, 4, 50_000);
  // Bugs: a repeat of a closed one, a same-title bug of another project, a repeat of a still-open one, one past the window, a merged duplicate.
  await req(env, { id: 10, type: 'bug', title: 'Login fails on PDA after 5 minutes', created: '2026-10-01T00:00:00Z', closed: '2026-10-05T00:00:00Z' });
  await req(env, { id: 11, type: 'bug', status: 'in_progress', title: 'PDA login fails after 10 minutes', created: '2026-11-24T00:00:00Z' });
  await req(env, { id: 12, type: 'bug', status: 'in_progress', project: 'sea-pms', title: 'Login fails on PDA after 5 minutes', created: '2026-11-24T00:00:00Z' });
  await req(env, { id: 13, type: 'bug', status: 'in_progress', title: 'Report export crashes on large month', created: '2026-11-10T00:00:00Z' });
  await req(env, { id: 14, type: 'bug', status: 'in_progress', title: 'Report export crashes for large month', created: '2026-11-24T00:00:00Z' });
  await req(env, { id: 15, type: 'bug', title: 'Printer queue stuck at kitchen', created: '2026-06-01T00:00:00Z', closed: '2026-06-02T00:00:00Z' });
  await req(env, { id: 16, type: 'bug', status: 'in_progress', title: 'Printer queue stuck at kitchen', created: '2026-11-24T00:00:00Z' });
  await req(env, { id: 17, type: 'bug', status: 'cancelled', title: 'Login fails on PDA after 5 minutes', created: '2026-11-25T00:00:00Z', closed: '2026-11-25T01:00:00Z', merged: 11 });
  await env.DB.prepare("INSERT INTO ai_usage (kind, model, cost_usd, created_at) VALUES ('assist', 'claude-haiku-5-5', 0.5, '2026-11-24T00:00:00Z')").run();
}

describe('AI-growth metrics (RT-1407 slice 4)', () => {
  it('counts AI finishes, first-pass acceptance, cost per request and escaped defects per week, newest first', async () => {
    const env = await testEnv();
    await seed(env);
    const out = await aiGrowth(ctxOf(env, OWNER), { weeks: 2, now: NOW });
    const [w48, w47] = out.weeks;
    expect([w48.week, w47.week]).toEqual(['2026-W48', '2026-W47']);
    expect(w48).toMatchObject({ finished: 3, ai_finished: 2, ai_share_pct: 66.7, first_pass: { clean: 1, of: 2, pct: 50 }, escaped_defects: 1 });
    expect(w48.cost).toEqual({ ai_vnd_per_rt: 200_000, usd_per_rt: 0.25 });
    expect(w47).toMatchObject({ finished: 1, ai_finished: 1, first_pass: { pct: 100 }, cost: { ai_vnd_per_rt: 50_000, usd_per_rt: 0 }, escaped_defects: 0 });
    expect(out.change).toEqual({ ai_finished: 1, first_pass_pct: -50, ai_vnd_per_rt: 150_000, recurring_defects: 1 });
  });

  it('flags a bug that repeats a closed bug of the same project inside the window only', async () => {
    const env = await testEnv();
    await seed(env);
    const w48 = (await aiGrowth(ctxOf(env, OWNER), { weeks: 1, now: NOW })).weeks[0];
    expect(w48.recurring_defects.items).toEqual([{ request: 'RT-0011', project: 'pad-order', title: 'PDA login fails after 10 minutes', repeats: 'RT-0010', similarity: 0.83 }]);
    await setSetting(env, CONFIG_KEY, JSON.stringify({ recurring_similarity: 0.9 }), 'now');
    expect((await aiGrowth(ctxOf(env, OWNER), { weeks: 1, now: NOW })).weeks[0].recurring_defects.count).toBe(0);
    await setSetting(env, CONFIG_KEY, JSON.stringify({ recurring_days: 365 }), 'now');
    const wide = (await aiGrowth(ctxOf(env, OWNER), { weeks: 1, now: NOW })).weeks[0].recurring_defects.items.map((d) => d.request);
    expect(wide).toEqual(['RT-0011', 'RT-0016']);
  });

  it('scopes to one project (no hub-wide model USD) and is team only', async () => {
    const env = await testEnv();
    await seed(env);
    const pda = await aiGrowth(ctxOf(env, OWNER), { project: 'pad-order', weeks: 1, now: NOW });
    expect(pda.weeks[0]).toMatchObject({ finished: 2, ai_finished: 2, cost: { ai_vnd_per_rt: 200_000, usd_per_rt: null } });
    const sea = await aiGrowth(ctxOf(env, OWNER), { project: 'sea-pms', weeks: 1, now: NOW });
    expect(sea.weeks[0]).toMatchObject({ finished: 1, ai_finished: 0, ai_share_pct: 0, first_pass: { pct: null }, recurring_defects: { count: 0 } });
    await expect(aiGrowth(ctxOf(env, PARTNER), {})).rejects.toThrow();
    expect(DEMO_TOOLS.map((t) => t.name)).toContain('get_ai_growth');
  });

  it('measures title overlap without accents, numbers or short words', () => {
    expect(titleSimilarity('Lỗi đăng nhập PDA sau 5 phút', 'Loi dang nhap PDA sau 10 phut')).toBe(1);
    expect(titleSimilarity('Crash', 'Crash')).toBe(0);
    expect(recurringDefects([], 0, 1, 1, 0.6)).toEqual([]);
  });
});
