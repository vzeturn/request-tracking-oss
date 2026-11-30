import { describe, expect, it } from 'vitest';
import { openSignedFile, signText } from '../src/services/fileLinks';
import { createRequest } from '../src/services/requests';
import { buildBrief } from '../src/services/triage';
import { FEATURE, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0148: the pictures of a request reach the AI pre-review; old signed /f links still serve them. */
async function setup(secret = 'test-secret') {
  const env = testEnv({ FILE_LINK_SECRET: secret } as never);
  const raw = (env.DB as unknown as { raw: { exec(sql: string): void } }).raw;
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  const file = async (id: string, type: string, extra: { comment?: number; draft?: number; at?: string; size?: number } = {}) => {
    await env.FILES.put(`k/${id}`, new TextEncoder().encode(`bytes-${id}`).buffer as ArrayBuffer);
    raw.exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
      VALUES ('${id}', ${made.id}, ${extra.comment ?? 'NULL'}, ${extra.draft ?? 0}, '${id}.bin', '${type}', ${extra.size ?? 10}, 'k/${id}', 'p', '${extra.at ?? '2026-11-18T01:00:00Z'}')`);
  };
  return { env, raw, id: made.id, file };
}

describe('signed picture links', () => {
  it('serves a request picture only with the right signature, never a draft, a comment file or a non-picture', async () => {
    const { env, raw, id, file } = await setup();
    raw.exec(`INSERT INTO comments (request_id, author, author_kind, body, internal, created_at) VALUES (${id}, 'o', 'owner', 'x', 1, '2026-11-18T00:00:00Z')`);
    await file('doc', 'application/pdf');
    await file('pic', 'image/png');
    await file('draft', 'image/png', { draft: 1 });
    await file('secret', 'image/png', { comment: 1 });
    const sig = (fileId: string) => signText('test-secret', `file:${fileId}`);
    const ok = await openSignedFile(env, 'pic', await sig('pic'));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Content-Type')).toBe('image/png');
    expect(await ok.text()).toBe('bytes-pic');
    expect((await openSignedFile(env, 'pic', `${await sig('pic')}x`)).status).toBe(404);
    expect((await openSignedFile(env, 'doc', await sig('pic'))).status).toBe(404);
    for (const other of ['doc', 'draft', 'secret']) expect((await openSignedFile(env, other, await sig(other))).status).toBe(404);
    expect((await openSignedFile(testEnv(), 'pic', await sig('pic'))).status).toBe(404);
  });
});

describe('pre-review pictures', () => {
  it('hands the reviewer the request pictures and public comment pictures, capped, never internal ones', async () => {
    const { env, raw, id, file } = await setup();
    raw.exec(`INSERT INTO comments (request_id, author, author_kind, body, internal, created_at) VALUES
      (${id}, 'o', 'owner', 'note', 1, '2026-11-18T00:00:00Z'), (${id}, 'p', 'partner', 'thêm ảnh', 0, '2026-11-18T00:00:00Z')`);
    await file('a', 'image/png');
    await file('big', 'image/jpeg', { size: 9_000_000 });
    await file('internal', 'image/png', { comment: 1 });
    await file('public', 'image/webp', { comment: 2 });
    await file('pdf', 'application/pdf');
    for (const n of [1, 2, 3]) await file(`more${n}`, 'image/gif', { at: `2026-11-18T02:0${n}:00Z` });
    const { brief } = await buildBrief(env, { ...FEATURE, id, project_id: 'pad-order' } as never);
    expect(brief.images?.map((image) => image.name)).toEqual(['a.bin', 'more1.bin', 'more2.bin', 'more3.bin']);
    expect(brief.images?.[0]).toMatchObject({ mediaType: 'image/png', data: btoa('bytes-a') });
    expect(brief.request).toContain('4 ảnh kèm ở cuối để bạn xem');
  });
});
