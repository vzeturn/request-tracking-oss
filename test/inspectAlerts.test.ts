import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { INSPECT_TOOLS, callInspectTool } from '../src/mcp/inspect';
import { testEnv } from './d1';

/** RT-0721: alert_list of the inspection console — active product alerts of a project. */

type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const body = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);
const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

async function setup() {
  const env = testEnv();
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('alert-proj', 'AP', 'sr', '', '', 1, 100, '2026-11-01T00:00:00Z')").run();
  return env;
}

async function incident(env: Env, fingerprint: string, count: number, firstAt: string, lastAt: string, title: string, text: string) {
  const id = Number((await env.DB.prepare(
    `INSERT INTO requests (project_id, type, title, description, status, priority, requester_name, requester_email, created_at, updated_at)
     VALUES ('alert-proj', 'bug', ?, ?, 'in_progress', 'high', 'x', 'x@x', ?, ?)`,
  ).bind(title, `Hệ thống AP tự gửi cảnh báo.\n\nNội dung cảnh báo:\n\`\`\`\n${text}\n\`\`\`\n\nCần: xử lý.`, firstAt, firstAt).run()).meta.last_row_id);
  await env.DB.prepare('INSERT INTO alert_incidents (project_id, fingerprint, request_id, count, first_at, last_at, last_comment_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind('alert-proj', fingerprint, id, count, firstAt, lastAt, lastAt).run();
  return id;
}

describe('alert_list', () => {
  it('is offered by the inspection console', () => {
    expect(INSPECT_TOOLS.map((t) => t.name)).toContain('alert_list');
  });

  it('lists only alerts active in the window, with source fields, frequency and the tracking request', async () => {
    const env = await setup();
    const recent = await incident(env, 'signal:schema-health', 12, ago(5), ago(0.1), 'Cảnh báo AP: schema-health lỗi', 'module: system-health\nworker: schema-probe\nenvironment: production\ntenant: demo\npassword=hunter2abc');
    await incident(env, 'old alert|', 3, ago(40), ago(20), 'Cảnh báo AP: cũ', 'module: old');
    const result = body(await callInspectTool(env, 'alert_list', { project: 'alert-proj' }));
    expect(result).toMatchObject({ project: 'alert-proj', window_days: 7, active_total: 1, returned: 1 });
    const [alert] = result.alerts;
    expect(alert).toMatchObject({
      fingerprint: 'signal:schema-health', count: 12, first_at: expect.any(String), last_at: expect.any(String),
      source: { module: 'system-health', worker: 'schema-probe', environment: 'production', tenant: 'demo' },
      request: { code: `RT-${String(recent).padStart(4, '0')}`, status: 'in_progress' },
    });
    expect(alert.excerpt).not.toContain('hunter2abc');
    expect(raw(env).prepare("SELECT request_id, tool, attachment_id FROM inspect_reads WHERE tool = 'alert_list'").all()).toEqual([{ request_id: 0, tool: 'alert_list', attachment_id: 'alert-proj:7d' }]);
  });

  it('widens the window with days and caps it at 30', async () => {
    const env = await setup();
    await incident(env, 'old alert|', 3, ago(40), ago(20), 'old', 'module: old');
    expect(body(await callInspectTool(env, 'alert_list', { project: 'alert-proj', days: 30 }))).toMatchObject({ window_days: 30, active_total: 1 });
    expect(body(await callInspectTool(env, 'alert_list', { project: 'alert-proj', days: 999 })).window_days).toBe(30);
  });

  it('reports a total beyond the limit and orders newest first', async () => {
    const env = await setup();
    await incident(env, 'a|', 1, ago(6), ago(3), 'a', 'module: a');
    await incident(env, 'b|', 1, ago(6), ago(1), 'b', 'module: b');
    const result = body(await callInspectTool(env, 'alert_list', { project: 'alert-proj', limit: 1 }));
    expect(result).toMatchObject({ active_total: 2, returned: 1 });
    expect(result.alerts[0].fingerprint).toBe('b|');
  });

  it('leaves out rows closed by the quiet window or folded onto another row, and counts them apart (RT-0728)', async () => {
    const env = await setup();
    await incident(env, 'open|', 1, ago(2), ago(0.5), 'open', 'module: a');
    await incident(env, 'quiet|', 1, ago(6), ago(4), 'quiet', 'module: b');
    await incident(env, 'folded|', 1, ago(6), ago(1), 'folded', 'module: c');
    await env.DB.prepare("UPDATE alert_incidents SET closed_at = ?, closed_reason = 'quiet' WHERE fingerprint = 'quiet|'").bind(ago(1)).run();
    await env.DB.prepare("UPDATE alert_incidents SET closed_at = ?, closed_reason = 'merged', merged_into = 'open|' WHERE fingerprint = 'folded|'").bind(ago(1)).run();
    const result = body(await callInspectTool(env, 'alert_list', { project: 'alert-proj' }));
    expect(result).toMatchObject({ active_total: 1, closed_in_window: 2, returned: 1 });
    expect(result.alerts.map((a: { fingerprint: string }) => a.fingerprint)).toEqual(['open|']);
  });

  it('refuses a bad or unknown project with a coded error, never an empty list', async () => {
    const env = await setup();
    const bad = await callInspectTool(env, 'alert_list', { project: '../x' });
    expect(isError(bad)).toBe(true);
    expect(body(bad).code).toBe('INVALID');
    const unknown = await callInspectTool(env, 'alert_list', { project: 'nope' });
    expect(isError(unknown)).toBe(true);
    expect(body(unknown).code).toBe('NOT_FOUND');
  });
});
