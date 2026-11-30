import { describe, expect, it } from 'vitest';
import { briefSite, cloudBrief } from '../src/services/cloudBrief';

/** RT-1490: owner-only steps are listed and settled before the first edit, never left silently at deliver. */
const pass = { mcp_url: 'https://x/mcp', token: 't', expires_at: 'e', secret_names: [] } as never;

describe('owner-only steps rule in the cloud brief', () => {
  it('asks for early settlement and evidence or an explicit wait at deliver', () => {
    const brief = cloudBrief({ code: 'RT-0001', title: 'x', description: 'y' }, 'P', '', pass, briefSite({}));
    expect(brief).toContain('lesson manual-step-left-to-owner');
    expect(brief).toContain('set_waiting owner with options');
    expect(brief).toContain('attach the evidence of that step');
  });
});
