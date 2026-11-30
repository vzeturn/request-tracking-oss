import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { INSPECT_TOOLS, callInspectTool } from '../src/mcp/inspect';
import { createRequest } from '../src/services/requests';
import type { FaultCapture } from '../src/services/faultShot';
import type { ViewCapture } from '../src/services/viewCheck';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0399: saved_view_check and fault_screenshot of the inspection console, every call logged. */

type Raw = { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Block = { type: string; text?: string; mimeType?: string };
const blocks = (result: unknown): Block[] => (result as { content: Block[] }).content;
const body = (result: unknown) => JSON.parse(blocks(result)[0]!.text!);
const reads = (env: Env, tool: string) => raw(env).prepare('SELECT request_id, tool, attachment_id FROM inspect_reads WHERE tool = ? ORDER BY id').all(tool);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);

describe('fault tools of the inspection console (RT-0399)', () => {
  it('lists both tools', () => {
    expect(INSPECT_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['saved_view_check', 'fault_screenshot']));
  });

  it('fault_screenshot returns the observation and the picture, and logs the call', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const fault: FaultCapture = async () => ({ png: PNG, seen: { texts: ['Máy dự án đang ngủ, đang thử lại'], facts: { retry_hint_seen: true }, calls: [{ method: 'GET', path: '/api/projects/pad-order/tenants', status: 200, served: 'simulated' }], rolled_back: false } });
    const result = await callInspectTool(env, 'fault_screenshot', { id: `RT-${own.id}`, role: 'partner', scenario: 'asleep_retry' }, undefined, undefined, undefined, undefined, undefined, undefined, { fault });
    expect(blocks(result)[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(body(result)).toMatchObject({ scenario: 'asleep_retry', project: 'pad-order', simulated_in_test_browser_only: true, seen: { facts: { retry_hint_seen: true } } });
    expect(reads(env, 'fault_screenshot')).toEqual([{ request_id: own.id, tool: 'fault_screenshot', attachment_id: 'asleep_retry:partner' }]);
  });

  it('saved_view_check returns the observation and cleanup, and logs the call', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const view: ViewCapture = async () => ({ png: PNG, seen: { search_value: 'RT-0', group_checked: false, row_count: 3, url: '/?q=RT-0', saved_listed: true, restored: true, cleanup: 'deleted' } });
    const result = await callInspectTool(env, 'saved_view_check', { id: String(own.id), role: 'owner' }, undefined, undefined, undefined, undefined, undefined, undefined, { view });
    expect(body(result)).toMatchObject({ cleanup: 'deleted', seen: { restored: true, row_count: 3 } });
    expect(reads(env, 'saved_view_check')).toEqual([{ request_id: own.id, tool: 'saved_view_check', attachment_id: 'owner' }]);
  });

  it('INVALID, UNAVAILABLE, CAPTURE_FAILED and NOT_FOUND are each logged', async () => {
    const env = testEnv();
    const own = await createRequest(ctxOf(env, PARTNER), FEATURE);
    const id = String(own.id);
    const run = async (name: string, args: Record<string, unknown>, ports?: { view?: ViewCapture; fault?: FaultCapture }) =>
      body(await callInspectTool(env, name, args, undefined, undefined, undefined, undefined, undefined, undefined, ports));
    expect(await run('fault_screenshot', { id, role: 'owner', scenario: 'melt' })).toMatchObject({ code: 'INVALID' });
    expect(await run('fault_screenshot', { id, role: 'owner', scenario: 'asleep_retry', project: 'Bad Id!' })).toMatchObject({ code: 'INVALID' });
    expect(await run('fault_screenshot', { role: 'owner', scenario: 'asleep_retry' })).toMatchObject({ code: 'INVALID' });
    expect(await run('saved_view_check', { id, role: 'nobody' })).toMatchObject({ code: 'INVALID' });
    expect(await run('saved_view_check', { id, role: 'owner' })).toMatchObject({ code: 'UNAVAILABLE' });
    expect(await run('fault_screenshot', { id, role: 'owner', scenario: 'asleep_retry' })).toMatchObject({ code: 'UNAVAILABLE' });
    const boom = async () => { throw new Error('timeout'); };
    expect(await run('saved_view_check', { id, role: 'owner' }, { view: boom })).toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(await run('fault_screenshot', { id, role: 'owner', scenario: 'server_error_rollback' }, { fault: boom })).toMatchObject({ code: 'CAPTURE_FAILED' });
    expect(await run('saved_view_check', { id: '9999', role: 'owner' }, { view: boom })).toMatchObject({ code: 'NOT_FOUND' });
    expect(await run('fault_screenshot', { id: '9999', role: 'owner', scenario: 'server_error_rollback' }, { fault: boom })).toMatchObject({ code: 'NOT_FOUND' });
    // 3 invalid fault + 1 invalid view + 2 unavailable + 2 capture failed + 2 not found = 10 logged calls
    expect((raw(env).prepare("SELECT COUNT(*) AS n FROM inspect_reads WHERE tool IN ('saved_view_check', 'fault_screenshot')").all() as { n: number }[])[0]!.n).toBe(10);
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL AND scope_request_id IS NOT NULL').all()).toEqual([{ n: 0 }]);
  });
});
