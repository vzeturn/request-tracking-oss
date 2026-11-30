import { describe, expect, it } from 'vitest';
import { PARALLEL_RULE, briefSite, cloudBrief } from '../src/services/cloudBrief';
import { cloudBriefLean } from '../src/services/cloudBriefLean';

/** Owner 2026-11-24 (RT-0964): routine sessions run independent parts and incidents in parallel subagents. */

const pass = { mcp_url: 'https://x/mcp', token: 't', expires_at: 'e', secret_names: [] } as never;
const request = { code: 'RT-0001', title: 'Sự cố', description: 'mất đồng bộ' };

describe('parallel subagent rule in cloud briefs', () => {
  it('sets caps, incident fan-out and keeps push/merge/deploy/deliver with the lead', () => {
    expect(PARALLEL_RULE).toContain('up to 6 at once, up to 12');
    expect(PARALLEL_RULE).toContain('one subagent per hypothesis');
    expect(PARALLEL_RULE).toContain('never push, merge, deploy or deliver');
    expect(PARALLEL_RULE).toContain("within the route's models");
  });

  it('is in both the full and the lean brief', () => {
    expect(cloudBrief(request, 'P', '', pass, briefSite({}))).toContain(PARALLEL_RULE);
    expect(cloudBriefLean(request, 'P', '', '', pass, briefSite({}))).toContain(PARALLEL_RULE);
  });
});
