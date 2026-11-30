import { describe, expect, it } from 'vitest';
import { deriveCloudPrep, cloudPrepText, prepText } from '../src/services/cloudPrep';
import { createRequest, getRequest } from '../src/services/requests';
import { AGENT, FEATURE, OWNER, ctxOf, testEnv } from './d1';

describe('chuẩn bị cho cloud (RT-1072)', () => {
  const project = { github: 'example-org/Example', toolchain: 'node' };

  it('derives repo, install, keys, tools and what the kit lacks', () => {
    const prep = deriveCloudPrep({ title: 'Deploy lên Fly', description: 'Cần FLY_API_TOKEN_EXAMPLE và SENTRY_DSN_EXAMPLE, ORDER_ID, đọc bảng orders' }, project, ['SENTRY_DSN_EXAMPLE']);
    expect(prep.repo).toBe('example-org/Example');
    expect(prep.install).toBe('pnpm install --frozen-lockfile');
    expect(prep.keys.sort()).toEqual(['FLY_API_TOKEN_EXAMPLE', 'SENTRY_DSN_EXAMPLE']);
    expect(prep.missing).toEqual(['FLY_API_TOKEN_EXAMPLE']);
    expect(prep.tools.join(' ')).toContain('flyctl');
    expect(prep.data).toEqual(['bảng orders']);
    const text = prepText(prep);
    expect(text).toContain('FLY_API_TOKEN_EXAMPLE (CHƯA có trong kit: request_capability)');
    expect(prepText(prep, ['FLY_API_TOKEN_EXAMPLE'])).toContain('Hub đã cấp trước vào kit: FLY_API_TOKEN_EXAMPLE');
  });

  it('points Docker and Testcontainers work at the shared Docker host, not the iMac (RT-1042)', () => {
    const prep = deriveCloudPrep({ title: 'Chạy bộ test Testcontainers', description: 'Cloud không có Docker daemon' }, project, []);
    expect(prep.tools.join(' ')).toContain('rt-docker-host');
  });

  it('says nothing is needed when the request names no key, permission or data', () => {
    const text = prepText(deriveCloudPrep({ title: 'Đổi nhãn nút' }, project, []));
    expect(text).toContain('Khoá: không cần thêm');
    expect(text).toContain('Repo: example-org/Example');
  });

  it('shows in get_request for the team, not for the partner', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, AGENT), { ...FEATURE, description: 'Cần OPS_PROBE_TOKEN để quét' }, { ownerDirect: true });
    const detail = await getRequest(ctxOf(env, OWNER), made.id);
    expect(detail.cloud_prep).toContain('Chuẩn bị cho cloud');
    expect(detail.cloud_prep).toContain('OPS_PROBE_TOKEN');
    expect(await cloudPrepText(env, { project_id: 'unknown-project' })).toBe('');
  });
});
