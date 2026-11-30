import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { receiveUpload, uploadLink } from '../src/services/uploadLinks';
import { act, addComment } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** Screenshots of a changed screen reach the requester: an agent session uploads them through a signed link. */
async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret' } as never);
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), made.id, 'approve');
  return { env, id: made.id, agent: ctxOf(env, AGENT) };
}

function post(url: string, name = 'after.png', bytes = 'png-bytes'): Request {
  const form = new FormData();
  form.set('file', new File([bytes], name, { type: 'image/png' }));
  return new Request(url, { method: 'POST', body: form });
}

const parts = (url: string) => {
  const [id, exp, sig] = new URL(url).pathname.split('/').slice(3);
  return { id: Number(id), exp: Number(exp), sig: sig! };
};

describe('upload links', () => {
  it('takes a file for a valid link and attaches it to the comment the requester reads', async () => {
    const { env, id, agent } = await setup();
    const link = await uploadLink(agent, id, Date.parse('2026-11-18T10:00:00Z'));
    expect(link.expires_at).toBe('2026-11-18T11:00:00.000Z');
    const { exp, sig } = parts(link.upload_url);
    const file = await receiveUpload(agent, id, exp, sig, post(link.upload_url), Date.parse('2026-11-18T10:30:00Z'));
    expect(file).toMatchObject({ filename: 'after.png', content_type: 'image/png', uploaded_by: AGENT.id });
    await addComment(agent, id, { body: 'Trước / Sau: màn hình Dashboard', attachment_ids: [file.id] });
    const detail = await getRequest(ctxOf(env, PARTNER), id);
    const comment = detail.comments.find((c) => c.body.startsWith('Trước / Sau'));
    expect(detail.attachments.find((a) => a.id === file.id)?.comment_id).toBe(comment?.id);
  });

  it('lets a cloud session attach the files it sent through its link (RT-0401)', async () => {
    const { env, id } = await setup();
    const cloud = ctxOf(env, { kind: 'agent', id: 'agent:cloud', name: 'AI (cloud)', source: 'mcp' });
    const link = await uploadLink(cloud, id, Date.parse('2026-11-18T10:00:00Z'));
    const { exp, sig } = parts(link.upload_url);
    // The upload door stores every link upload as the iMac agent (src/index.ts).
    const file = await receiveUpload(ctxOf(env, AGENT), id, exp, sig, post(link.upload_url, 'report.json'), Date.parse('2026-11-18T10:30:00Z'));
    await addComment(cloud, id, { body: 'Báo cáo kiểm thử', attachment_ids: [file.id] });
    const detail = await getRequest(ctxOf(env, PARTNER), id);
    const comment = detail.comments.find((c) => c.body === 'Báo cáo kiểm thử');
    expect(detail.attachments.find((a) => a.id === file.id)?.comment_id).toBe(comment?.id);
  });

  it('never lets a person attach an agent upload', async () => {
    const { env, id, agent } = await setup();
    const link = await uploadLink(agent, id, Date.parse('2026-11-18T10:00:00Z'));
    const { exp, sig } = parts(link.upload_url);
    const file = await receiveUpload(agent, id, exp, sig, post(link.upload_url), Date.parse('2026-11-18T10:30:00Z'));
    await addComment(ctxOf(env, PARTNER), id, { body: 'Thử gắn tệp của AI', attachment_ids: [file.id] });
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.attachments.find((a) => a.id === file.id)?.comment_id ?? null).toBeNull();
  });

  it('refuses an expired link, a wrong signature and another request', async () => {
    const { id, agent } = await setup();
    const at = Date.parse('2026-11-18T10:00:00Z');
    const { exp, sig } = parts((await uploadLink(agent, id, at)).upload_url);
    const late = at + 61 * 60 * 1000;
    await expect(receiveUpload(agent, id, exp, sig, post('https://rt.test/x'), late)).rejects.toMatchObject({ status: 403 });
    await expect(receiveUpload(agent, id, exp, `${sig}x`, post('https://rt.test/x'), at)).rejects.toMatchObject({ status: 403 });
    await expect(receiveUpload(agent, id + 1, exp, sig, post('https://rt.test/x'), at)).rejects.toMatchObject({ status: 403 });
    await expect(receiveUpload(agent, id, exp + 1, sig, post('https://rt.test/x'), at)).rejects.toMatchObject({ status: 403 });
  });

  it('gives no link while signed links are off', async () => {
    const { env, id } = await setup();
    await expect(uploadLink(ctxOf({ ...env, FILE_LINK_SECRET: undefined }, AGENT), id)).rejects.toMatchObject({ status: 503 });
  });
});
