import { describe, expect, it } from 'vitest';
import type { Splitter } from '../src/ai/splitter';
import { usageOf } from '../src/ai/usage';
import type { Env } from '../src/env';
import { handoverProject } from '../src/services/opsChannel';
import { tenantOptions } from '../src/services/projectTenants';
import { createRequest } from '../src/services/requests';
import { analyzeSources } from '../src/services/split';
import type { LibraryClient } from '../src/services/libraryClient';
import { OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

/** RT-0271: optional project and customer on /documents, stamped on the requests and shown to the AI. */

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const TENANTS = [{ tenant_id: 'hotel-b', name: 'Khách sạn B' }, { tenant_id: 'hotel-a', name: 'Khách sạn A' }, { tenant_id: 'bad id!', name: 'x' }];
const client: LibraryClient = { call: async (_channel, tool) => { if (tool !== 'library_tenants') throw new Error(tool); return { tenants: TENANTS }; } };
const EMPTY = {
  project_id: '', type: null, title: '', priority: 'normal', severity: null, desired_date: '', description: '',
  business_reason: '', current_behavior: '', expected_behavior: '', steps_to_reproduce: '', acceptance_criteria: '',
  location: '', environment: '', affected_scope: '', tenant_id: '',
} as const;
const READY = { type: 'feature', title: 'In phiếu riêng cho từng món', description: 'Bếp cần phiếu riêng cho từng món sau phiếu tổng để xào nấu đúng thứ tự.' };

async function setup(withChannel = true): Promise<Env> {
  const env = testEnv({ OPS_VAULT_KEY: VAULT_KEY } as Partial<Env>);
  if (withChannel) {
    await handoverProject(ctxOf(env, OWNER), {
      project_id: 'pad-order', mcp_url: 'https://ops.acme.example.com/mcp', mcp_token: 'root-key-SECRET-12345',
      read_tools: ['library_overview', 'library_tenants'], write_tools: [], summary: 'Dự án thử.', runbook: 'Dùng công cụ thư viện.', changes: 'Thêm thư viện.',
    });
  }
  return env;
}

function splitter(requests: Array<Record<string, unknown>>) {
  const hints: string[] = [];
  const run: Splitter = async (_projects, _sources, _note, hint = '') => {
    hints.push(hint);
    return { output: { summary: 'Tách xong.', notes: '', requests: requests.map((r) => ({ ...EMPTY, ...r })) as never }, model: 'fake', usage: usageOf('claude-sonnet-5-5', { input_tokens: 10, output_tokens: 10 }) };
  };
  return { run, hints };
}
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  f.append('files', new File(['Góp ý cuộc họp: bếp cần phiếu riêng'], 'gop-y.txt', { type: 'text/plain' }));
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};

describe('project customers', () => {
  it('lists a project’s customers sorted, hides malformed ids, and has no list without a channel', async () => {
    const env = await setup();
    expect(await tenantOptions(ctxOf(env, PARTNER), 'pad-order', client)).toEqual({
      available: true, tenants: [{ tenant_id: 'hotel-a', name: 'Khách sạn A' }, { tenant_id: 'hotel-b', name: 'Khách sạn B' }],
    });
    expect(await tenantOptions(ctxOf(env, OWNER), 'site-backup', client)).toEqual({ available: false, tenants: [], reason: 'off' });
    await expect(tenantOptions(ctxOf(env, PARTNER), 'site-backup', client)).rejects.toMatchObject({ status: 404 });
  });

  it('stamps the chosen project and customer on every split request', async () => {
    const env = await setup();
    const { run, hints } = splitter([{ ...READY, project_id: 'site-backup', tenant_id: 'hotel-b' }]);
    const out = await analyzeSources(ctxOf(env, PARTNER), form({ project_id: 'pad-order', tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' }), run, client);
    expect(out.items[0]!.draft).toMatchObject({ project_id: 'pad-order', tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });
    expect(out.items[0]!.ready).toBe(true);
    expect(hints[0]).toContain('pad-order');
    expect(hints[0]).toContain('hotel-a');
  });

  it('with only a project, lets the AI pick a customer from the list and drops one it made up', async () => {
    const env = await setup();
    const { run, hints } = splitter([{ ...READY, tenant_id: 'hotel-b' }, { ...READY, tenant_id: 'hotel-z' }]);
    const out = await analyzeSources(ctxOf(env, PARTNER), form({ project_id: 'pad-order' }), run, client);
    expect(hints[0]).toContain('- hotel-a: Khách sạn A');
    expect(out.items.map((i) => [i.draft.project_id, i.draft.tenant_id, i.draft.tenant_name])).toEqual([
      ['pad-order', 'hotel-b', 'Khách sạn B'], ['pad-order', '', ''],
    ]);
  });

  it('leaves both to the AI when nothing is chosen, and refuses a customer without a project', async () => {
    const env = await setup();
    const { run, hints } = splitter([{ ...READY, project_id: 'pad-order', tenant_id: 'hotel-b' }]);
    const out = await analyzeSources(ctxOf(env, PARTNER), form({}), run, client);
    expect(hints[0]).toBe('');
    expect(out.items[0]!.draft).toMatchObject({ project_id: 'pad-order', tenant_id: '', tenant_name: '' });
    await expect(analyzeSources(ctxOf(env, PARTNER), form({ tenant_id: 'hotel-a' }), run, client)).rejects.toMatchObject({ status: 400 });
    await expect(analyzeSources(ctxOf(env, PARTNER), form({ project_id: 'no-such' }), run, client)).rejects.toMatchObject({ status: 400 });
  });

  it('stores the customer on the created request and refuses a malformed one', async () => {
    const env = await setup(false);
    const ctx = ctxOf(env, PARTNER);
    const made = await createRequest(ctx, { ...READY, project_id: 'pad-order', priority: 'normal', tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });
    expect(made).toMatchObject({ tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });
    const plain = await createRequest(ctx, { ...READY, project_id: 'pad-order', priority: 'normal' });
    expect(plain).toMatchObject({ tenant_id: '', tenant_name: '' });
    await expect(createRequest(ctx, { ...READY, project_id: 'pad-order', priority: 'normal', tenant_id: 'x y' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('form without a type (RT-0272)', () => {
  it('files a request with no type as unclassified, keeping every detail, and lists its customer', async () => {
    const { listRequests, updateContent } = await import('../src/services/requests');
    const { applyVerdict } = await import('../src/services/triage');
    const env = await setup(false);
    const ctx = ctxOf(env, PARTNER);
    const made = await createRequest(ctx, {
      project_id: 'pad-order', title: 'Quét CCCD lỗi trên máy quầy', priority: 'normal', type: '',
      description: 'Quét CCCD báo lỗi trên máy quầy lễ tân từ sáng nay, cả ba máy.', steps_to_reproduce: '1. Mở quét 2. Đưa thẻ vào',
      tenant_id: 'hotel-a', tenant_name: 'Khách sạn A',
    });
    expect(made).toMatchObject({ type: 'change', priority: 'normal', steps_to_reproduce: '1. Mở quét 2. Đưa thẻ vào', tenant_name: 'Khách sạn A' });
    const listed = (await listRequests(ctx, {})).find((r) => r.id === made.id)!;
    expect(listed).toMatchObject({ tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });

    // The AI pre-review then sets type, priority and severity (ADR 0017).
    const row = (env.DB as unknown as { raw: { prepare: (sql: string) => { get: (...a: unknown[]) => unknown } } }).raw.prepare('SELECT * FROM requests WHERE id = ?').get(made.id) as Record<string, unknown>;
    const detail = await applyVerdict(env, row, { suggested_type: 'bug', suggested_priority: 'high', suggested_severity: 'major', estimate_hours: 2 } as never);
    expect(detail).toContain('Báo lỗi');

    // The requester may still change the customer (or set it to the whole platform) while the request is editable.
    const edited = await updateContent(ctx, made.id, { ...READY, project_id: 'pad-order', priority: 'high', type: 'bug', severity: 'major', tenant_id: '' });
    expect(edited).toMatchObject({ tenant_id: '', tenant_name: '', type: 'bug' });
  });
});

describe('priority-only change (RT-0366 L2)', () => {
  it('changes just the priority, logs it, and keeps the rest', async () => {
    const { updatePriority } = await import('../src/services/requests');
    const env = await setup(false);
    const ctx = ctxOf(env, PARTNER);
    const made = await createRequest(ctx, { ...READY, project_id: 'pad-order', priority: 'normal', tenant_id: 'hotel-a', tenant_name: 'Khách sạn A' });
    const next = await updatePriority(ctx, made.id, { priority: 'urgent' });
    expect(next).toMatchObject({ priority: 'urgent', title: made.title, tenant_id: 'hotel-a' });
    expect(next.events.some((e) => e.kind === 'content_edited' && e.detail === 'priority')).toBe(true);
    const again = await updatePriority(ctx, made.id, { priority: 'urgent' });
    expect(again.events.filter((e) => e.detail === 'priority')).toHaveLength(1);
  });

  it('refuses an unknown priority, a viewer, and a partner once the request is approved', async () => {
    const { updatePriority } = await import('../src/services/requests');
    const env = await setup(false);
    const partner = ctxOf(env, PARTNER);
    const made = await createRequest(partner, { ...READY, project_id: 'pad-order', priority: 'normal' });
    await expect(updatePriority(partner, made.id, { priority: 'asap' })).rejects.toMatchObject({ status: 400 });
    await expect(updatePriority(partner, made.id, {})).rejects.toMatchObject({ status: 400 });
    await expect(updatePriority(ctxOf(env, VIEWER), made.id, { priority: 'high' })).rejects.toBeDefined();
    (env.DB as unknown as { raw: { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } } }).raw.prepare("UPDATE requests SET status = 'approved' WHERE id = ?").run(made.id);
    await expect(updatePriority(partner, made.id, { priority: 'high' })).rejects.toMatchObject({ status: 409 });
    await expect(updatePriority(ctxOf(env, OWNER), made.id, { priority: 'high' })).resolves.toMatchObject({ priority: 'high' });
  });
});
