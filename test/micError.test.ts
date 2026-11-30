import { describe, expect, it } from 'vitest';
import { micErrorText } from '../web/src/voice/micError';

// RT-0270: every microphone failure is explained with how to fix it.
describe('micErrorText', () => {
  const err = (name: string) => Object.assign(new Error(name), { name });

  it('blocked permission points at the lock icon', () => {
    expect(micErrorText(err('NotAllowedError'))).toMatch(/ổ khoá.*Cho phép micro/);
    expect(micErrorText(err('SecurityError'))).toMatch(/Cho phép micro/);
  });

  it('missing microphone says to plug one in', () => {
    expect(micErrorText(err('NotFoundError'))).toMatch(/Không tìm thấy micro/);
    expect(micErrorText(err('OverconstrainedError'))).toMatch(/Không tìm thấy micro/);
  });

  it('busy microphone names the likely culprit', () => {
    expect(micErrorText(err('NotReadableError'))).toMatch(/ứng dụng khác/);
  });

  it('anything else still offers a way forward', () => {
    expect(micErrorText(new Error('boom'))).toMatch(/thử lại hoặc gõ chữ/);
    expect(micErrorText(undefined)).toMatch(/thử lại hoặc gõ chữ/);
  });
});
