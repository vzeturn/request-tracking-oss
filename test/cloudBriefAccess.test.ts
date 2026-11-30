import { describe, expect, it } from 'vitest';
import { DISPATCH_FILE, passLoad, passText } from '../src/services/cloudBrief';

const pass = { token: 'cp_1_99_sig', mcp_url: 'https://rt.test/mcp/cloud', expires_at: '2026-12-01T00:00:00Z', secret_names: [] };

describe('passText (ADR 0111)', () => {
  it('sends the Access service-token headers from the loaded variables when the pass carries them', () => {
    const text = passText('RT-0001', { ...pass, access: { client_id: 'id.access', client_secret: 'sec' } });
    expect(text).toContain('-H "CF-Access-Client-Id: $RT_AC_ID" -H "CF-Access-Client-Secret: $RT_AC_SECRET"');
    expect(text).not.toContain('sec\'');
    expect(text).not.toContain('id.access');
  });

  it('adds nothing when the pass has no Access token', () => {
    expect(passText('RT-0001', pass)).not.toContain('CF-Access');
  });

  it('names the dispatch answer as the only source of the pass and never writes the token itself (cloud 28/11)', () => {
    const text = passText('RT-0001', pass);
    expect(text).not.toContain(pass.token);
    expect(text).toContain(DISPATCH_FILE);
    expect(text).toContain('items[]');
    expect(text).toContain('401');
    expect(text).toContain(passLoad('RT-0001'));
    expect(passLoad('RT-0001')).toContain('i.get("code")=="RT-0001"');
    expect(text).toContain('Authorization: Bearer $RT_PASS');
  });

  it('states that deliver does not need log_work from a cloud pass', () => {
    expect(passText('RT-0001', pass)).toMatch(/No log_work: .*deliver does not ask a cloud pass for it/);
  });
});
