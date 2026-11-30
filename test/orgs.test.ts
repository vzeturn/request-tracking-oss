import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/env';
import { saveProject, saveUser } from '../src/services/admin';
import { invoiceHtml, listInvoices } from '../src/services/invoices';
import { listOrgs, saveOrg } from '../src/services/orgs';
import { createRequest, listRequests } from '../src/services/requests';
import { getCostMonth, listCostMonths, logWork } from '../src/services/work';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv , approveIfPending } from './d1';

const OUTSIDER: Actor = { kind: 'partner', id: 'lan@khac.vn', name: 'Lan', source: 'web', org: 'khac' };

describe('organisations', () => {
  it('lets a partner know only their own organisation', async () => {
    const env = testEnv();
    expect((await listOrgs(ctxOf(env, OWNER))).map((o) => o.id)).toEqual(['acme', 'sr']);
    expect(await listOrgs(ctxOf(env, PARTNER))).toEqual([{ id: 'acme', name: 'Acme' }]);
    await expect(saveOrg(ctxOf(env, PARTNER), { id: 'khac', name: 'Khác' })).rejects.toMatchObject({ status: 403 });
  });

  it('refuses a project or person for an organisation that does not exist', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    await expect(saveProject(owner, { id: 'moi', name: 'Dự án mới', org: 'azol' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(saveProject(owner, { id: 'moi', name: 'Dự án mới' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(saveUser(owner, { email: 'x@khac.vn', name: 'Xuân', role: 'partner', org: 'khac' })).rejects.toMatchObject({ code: 'INVALID' });
    await saveOrg(owner, { id: 'khac', name: 'Công ty Khác' });
    expect((await saveProject(owner, { id: 'moi', name: 'Dự án mới', org: 'khac' })).find((p) => p.id === 'moi')?.org).toBe('khac');
  });

  it('keeps each organisation in its own lane and names it on every request', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    await saveOrg(owner, { id: 'khac', name: 'Công ty Khác' });
    await saveProject(owner, { id: 'moi', name: 'Dự án mới', org: 'khac' });
    await createRequest(owner, FEATURE);
    await createRequest(owner, { ...FEATURE, project_id: 'moi' });
    const all = await listRequests(owner, {});
    expect(all.map((r) => r.org_name).sort()).toEqual(['Acme', 'Công ty Khác']);
    expect((await listRequests(owner, { org: 'khac' })).map((r) => r.project_id)).toEqual(['moi']);
    expect((await listRequests(ctxOf(env, OUTSIDER), {})).map((r) => r.project_id)).toEqual(['moi']);
    // A partner cannot widen their view with the filter.
    expect(await listRequests(ctxOf(env, OUTSIDER), { org: 'acme' })).toEqual([]);
  });

  it('shows costs and invoices only to the billed organisation and the team', async () => {
    const env = testEnv();
    const outsider = ctxOf(env, OUTSIDER);
    await expect(listCostMonths(outsider)).rejects.toMatchObject({ status: 403 });
    await expect(getCostMonth(outsider, '2026-11')).rejects.toMatchObject({ status: 403 });
    await expect(listInvoices(outsider)).rejects.toMatchObject({ status: 403 });
    await expect(invoiceHtml(outsider, '2026-11')).rejects.toMatchObject({ status: 403 });
    expect(await listCostMonths(ctxOf(env, PARTNER))).toEqual([]);
  });

  it('shows the owner every organisation\'s costs while an invoice stays on the billed one (RT-0391)', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    const month = new Date().toISOString().slice(0, 7);
    await logWork(owner, { project_id: 'site-backup', kind: 'labor', description: 'Sửa agent sao lưu nội bộ', hours: 2 });
    await logWork(owner, { project_id: 'pad-order', kind: 'labor', description: 'Sửa bộ lọc tenant cho đối tác', hours: 1 });
    // The cost page used to force p.org = 'acme', so SR's own projects were invisible even to the owner.
    const seen = await getCostMonth(owner, month);
    expect(seen.work_logs.map((log) => log.project_id).sort()).toEqual(['pad-order', 'site-backup']);
    expect(await listCostMonths(owner)).toContain(month);
    // A partner still sees only its own organisation, and an invoice counts only the billed one.
    const partner = await getCostMonth(ctxOf(env, PARTNER), month);
    expect(partner.work_logs.map((log) => log.project_id)).toEqual(['pad-order']);
    const billed = await getCostMonth(owner, month, 'acme');
    expect(billed.work_logs.map((log) => log.project_id)).toEqual(['pad-order']);
    expect(billed.logged_total_vnd).toBeLessThan(seen.logged_total_vnd);
  });
});
