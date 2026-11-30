import { describe, expect, it } from 'vitest';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { issueCloudPass } from '../src/services/cloudPass';
import { handleCloudMcp } from '../src/mcp/cloud';
import { PART_BYTES } from '../src/mcp/attachmentTool';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

/** RT-0621: a cloud session gets every attached file, binary ones as base64 parts, not a sign-in link. */
type Block = { type: string; text?: string; data?: string; resource?: { uri: string; mimeType: string; blob: string } };

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret' } as never);
  const made = await createRequest(ctxOf(env, PARTNER), FEATURE);
  await act(ctxOf(env, OWNER), made.id, 'approve');
  const raw = (env.DB as unknown as { raw: { exec(sql: string): void } }).raw;
  const put = async (id: string, filename: string, type: string, bytes: Uint8Array) => {
    await env.FILES.put(`k/${id}`, bytes.buffer as ArrayBuffer);
    raw.exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
      VALUES ('${id}', ${made.id}, NULL, 0, '${filename}', '${type}', ${bytes.length}, 'k/${id}', 'p', '2026-11-21T01:00:00Z')`);
  };
  const pass = await issueCloudPass(ctxOf(env, AGENT), made.id, 'session_abc');
  const call = async (args: Record<string, unknown>) => ((await (await handleCloudMcp(env, new Request('https://rt.test/mcp/cloud', {
    method: 'POST', headers: { Authorization: `Bearer ${pass.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_attachment', arguments: args } }),
  }), () => undefined)).json()) as { result: { content: Block[]; isError?: boolean } }).result;
  return { put, call };
}

const bytesOf = (blob: string) => Uint8Array.from(atob(blob), (c) => c.charCodeAt(0));

describe('get_attachment for binary files (RT-0621)', () => {
  it('returns a zip as base64 parts that rebuild the exact file', async () => {
    const { put, call } = await setup();
    const zip = new Uint8Array(PART_BYTES + 1234).map((_, i) => (i * 31 + 7) % 256);
    zip.set([0x50, 0x4b, 0x03, 0x04]);
    await put('zip1', 'email-trien-khai.zip', 'application/zip', zip);

    const first = await call({ attachment_id: 'zip1' });
    expect(first.isError).toBeUndefined();
    expect(first.content[0]!.text).toContain(`offset ${PART_BYTES}`);
    expect(first.content[1]).toMatchObject({ type: 'resource', resource: { uri: 'attachment://zip1', mimeType: 'application/zip' } });
    const second = await call({ attachment_id: 'zip1', offset: PART_BYTES });
    expect(second.content[0]!.text).toContain('last part');

    const rebuilt = new Uint8Array([...bytesOf(first.content[1]!.resource!.blob), ...bytesOf(second.content[1]!.resource!.blob)]);
    expect(rebuilt.length).toBe(zip.length);
    expect(rebuilt.every((b, i) => b === zip[i])).toBe(true);
    expect(JSON.stringify(first)).not.toContain('sign-in required');
  });

  it('keeps images and text inline and refuses a bad offset', async () => {
    const { put, call } = await setup();
    await put('png1', 'a.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
    await put('txt1', 'a.txt', 'text/plain', new TextEncoder().encode('xin chào'));
    expect((await call({ attachment_id: 'png1' })).content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect((await call({ attachment_id: 'txt1' })).content[0]!.text).toContain('xin chào');
    expect((await call({ attachment_id: 'txt1', offset: -1 })).isError).toBe(true);
    expect((await call({ attachment_id: 'png1', offset: 99 })).isError).toBe(true);
    await put('big1', 'log.txt', 'text/plain', new TextEncoder().encode('a'.repeat(70_000)));
    const big = await call({ attachment_id: 'big1' });
    expect(big.content[1]).toMatchObject({ type: 'resource', resource: { mimeType: 'text/plain' } });
    expect(bytesOf(big.content[1]!.resource!.blob).length).toBe(70_000);
  });
});
