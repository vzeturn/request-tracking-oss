import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('deploy.mjs --plan', () => {
  it('prints the risk plan as JSON without touching wrangler', () => {
    const res = spawnSync('node', ['scripts/deploy.mjs', '--plan', '--base', 'HEAD', '--allow-dirty'], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    const plan = JSON.parse(res.stdout.trim().split('\n').pop() ?? '{}');
    expect(Object.keys(plan).sort()).toEqual(['reasons', 'risk', 'willSkipTests', 'windows']);
    expect(plan.risk).toBe('light');
    expect(plan.windows.gradualSeconds).toBe(90);
  });
  it('forces the risky window with --risk=risky', () => {
    const res = spawnSync('node', ['scripts/deploy.mjs', '--plan', '--base', 'HEAD', '--allow-dirty', '--risk=risky'], { encoding: 'utf8' });
    const plan = JSON.parse(res.stdout.trim().split('\n').pop() ?? '{}');
    expect(plan.risk).toBe('risky');
    expect(plan.windows.gradualSeconds).toBe(300);
  });
});
