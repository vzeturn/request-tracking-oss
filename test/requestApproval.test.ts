import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

// RT-0749: a request the project owner files is born approved; a partner's still waits for approval.
describe('who needs approval', () => {
  it('approves a request the owner creates, with no waiting step', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, OWNER), FEATURE);
    expect(made.status).toBe('approved');
    const row = await env.DB.prepare('SELECT decided_by, decided_at FROM requests WHERE id = ?').bind(made.id).first<{ decided_by: string; decided_at: string }>();
    expect(row?.decided_by).toBe(OWNER.name);
    expect(row?.decided_at).toBeTruthy();
    expect((await getRequest(ctxOf(env, OWNER), made.id)).status).toBe('approved');
  });

  it('keeps a partner request waiting for approval', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
    expect(made.status).toBe('submitted');
    const row = await env.DB.prepare('SELECT decided_by, decided_at FROM requests WHERE id = ?').bind(made.id).first<{ decided_by: string | null; decided_at: string | null }>();
    expect(row?.decided_by).toBeNull();
    expect(row?.decided_at).toBeNull();
  });
});
