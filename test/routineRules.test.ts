import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { bootstrapCommand, bootstrapRules } from '../src/services/cloudBrief';
import { LEAD_RULES, leadCurlRules, promptUsesCurlLead, routineAllowedTools, routineUpdateBody } from '../src/services/routineRules';

const doc = readFileSync('docs/CLOUD_ROUTINE_PERMISSIONS.md', 'utf8');
/** The placeholder the doc writes for the hub URL (the worker var PUBLIC_URL). */
const HUB = 'https://<hub-host>';
const docList = (): string[] => JSON.parse(/```json\n(\[[\s\S]*?\])\n```/.exec(doc)?.[1] ?? '[]') as string[];

describe('routine allow list (RT-1625)', () => {
  it('equals the JSON block of docs/CLOUD_ROUTINE_PERMISSIONS.md', () => {
    expect(routineAllowedTools(HUB)).toEqual(docList());
    expect(routineAllowedTools(HUB)).toHaveLength(46);
  });

  it('carries the bootstrap and lead.sh rules, and the curl pair only on request', () => {
    const list = routineAllowedTools(HUB);
    for (const rule of [...bootstrapRules(HUB), ...LEAD_RULES]) expect(list, rule).toContain(rule);
    for (const rule of leadCurlRules(HUB)) {
      expect(list).not.toContain(rule);
      expect(routineAllowedTools(HUB, true), rule).toContain(rule);
      expect(doc, rule).toContain(rule);
    }
    expect(routineAllowedTools(HUB, true)).toHaveLength(48);
  });

  it('has no duplicate entry and no bare wildcard', () => {
    const list = routineAllowedTools(HUB, true);
    expect(new Set(list).size).toBe(list.length);
    expect(list).not.toContain('Bash(*)');
  });

  it('allows every part of the lead.sh and bootstrap commands the briefs use', () => {
    const list = routineAllowedTools(HUB);
    expect(list).toContain(`Bash(${bootstrapCommand(HUB).split(' && ')[0]})`);
    expect(list).toContain('Bash(bash /tmp/rt-lead.sh*)');
  });

  it('builds the update body: whole ccr, only allowed_tools replaced, curl pair kept for a curl prompt', () => {
    const ccr = { environment_id: 'env_1', events: [{ a: 1 }], session_context: { allowed_tools: ['Read'], sources: [{ s: 1 }], model: 'm' } };
    const cp = routineUpdateBody({ trigger: { job_config: { ccr }, derived_state: { prompt: 'cp web/public/cloud/lead.sh /tmp/rt-lead.sh' } } }, HUB);
    expect(cp.job_config.ccr.session_context?.allowed_tools).toEqual(routineAllowedTools(HUB, false));
    expect(cp.job_config.ccr.session_context).toMatchObject({ sources: [{ s: 1 }], model: 'm' });
    expect(cp.job_config.ccr.environment_id).toBe('env_1');
    const curl = routineUpdateBody({ trigger: { job_config: { ccr }, derived_state: { prompt: 'run curl -fsSL --retry 3 https://hub.example/cloud/lead.sh -o /tmp/rt-lead.sh' } } }, 'https://hub.example');
    expect(curl.job_config.ccr.session_context?.allowed_tools).toEqual(routineAllowedTools('https://hub.example', true));
    expect(curl.job_config.ccr.session_context?.allowed_tools).toContain('Bash(curl -fsSL --retry 3 https://hub.example/cloud/lead.sh -o /tmp/rt-lead.sh*)');
    expect(promptUsesCurlLead('x')).toBe(false);
    expect(() => routineUpdateBody({ trigger: { job_config: { ccr: {} } } }, HUB)).toThrow(/environment_id/);
  });
});
