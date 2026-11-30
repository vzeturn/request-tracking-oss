import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeOverlay, deployProblems, merge, parseJsonc, render, stripJsonc } from '../scripts/wranglerConfigCore.mjs';

const template = readFileSync('wrangler.template.jsonc', 'utf8');
const overlay = {
  account_id: 'acc',
  workers_dev: false,
  routes: [{ pattern: 'hub.example', custom_domain: true }],
  d1_databases: [{ binding: 'DB', database_name: 'rt-db', database_id: '11111111-2222-3333-4444-555555555555', migrations_dir: 'migrations' }],
  vpc_services: [{ binding: 'GATEWAY', service_id: 'g' }, { binding: 'OPS_SHOP', service_id: 's' }],
  vars: { PUBLIC_URL: 'https://hub.example', BILLED_ORG: 'acme', MCP_ACCESS_AUD: 'aud', MCP_ACCESS_ENFORCE: 'mcp,cloud,inspect,partner', OPS_VPC_BINDINGS: 'OPS_SHOP' },
};

describe('wrangler config rendering (RT-1541)', () => {
  it('strips comments and trailing commas but not string contents', () => {
    expect(JSON.parse(stripJsonc('{ // note\n "a": "http://x/*y*/", /* b */ "c": [1, 2,], }'))).toEqual({ a: 'http://x/*y*/', c: [1, 2] });
  });

  it('merges objects, replaces arrays and removes keys set to null', () => {
    expect(merge({ a: { b: 1, c: 2 }, list: [1], gone: true }, { a: { c: 3 }, list: [2, 3], gone: null })).toEqual({ a: { b: 1, c: 3 }, list: [2, 3] });
  });

  it('reads an overlay as JSONC text or as its base64', () => {
    const text = '// private\n{ "account_id": "acc" }';
    expect(decodeOverlay(text)).toEqual({ account_id: 'acc' });
    expect(decodeOverlay(Buffer.from(text).toString('base64'))).toEqual({ account_id: 'acc' });
    expect(() => decodeOverlay('[1]')).toThrow('JSON object');
  });

  it('keeps the committed template free of any deployment: no account, route, database or audience', () => {
    const config = parseJsonc(template);
    expect(config.account_id).toBeUndefined();
    expect(config.routes).toBeUndefined();
    expect(config.vpc_services).toBeUndefined();
    expect(config.services).toBeUndefined();
    expect(config.d1_databases[0].database_id).toBe('00000000-0000-0000-0000-000000000000');
    for (const name of ['ACCESS_AUD', 'MCP_ACCESS_AUD', 'ACCESS_TEAM_DOMAIN', 'CF_ACCOUNT_ID', 'ROUTINE_FIRE_URL', 'CODE_RUNNER_URL', 'EMAIL_FROM']) expect(config.vars[name]).toBe('');
    // RT-1541: every deployment-identity var is in the template, neutral (empty).
    for (const name of ['BILLED_ORG', 'PARTNER_NAME', 'TEST_EMAIL_DOMAIN', 'INTERNAL_DOMAINS', 'CLOUD_COST_CONFIG', 'UI_REVIEW_PROJECTS', 'LOG_SWEEP_PROJECTS', 'COMPAT_PROJECT', 'COMPAT_ALERT_TITLE', 'COMPAT_ALERT_INTRO', 'COMPAT_RERUN_HINT', 'ROADMAP_ARTIFACT_URL', 'CLOUD_BRIEF_SITE_NOTES', 'CLOUD_BRIEF_LEAN_NOTES', 'BACKUP_DRILL_KEYS', 'BACKUP_DRILL_NOTES', 'LEGACY_SYSTEM_NAMES', 'ROUTINE_ORGS', 'ROUTINE_ORGS_2']) expect(config.vars[name], name).toBe('');
    expect(deployProblems(config).length).toBeGreaterThan(0);
  });

  it('renders a deployable config from the template and an overlay', () => {
    const { config, text } = render(template, overlay);
    expect(deployProblems(config)).toEqual([]);
    expect(config.vars.ENVIRONMENT).toBe('production');
    expect(config.durable_objects.bindings).toHaveLength(2);
    expect(text.startsWith('// GENERATED')).toBe(true);
    expect(parseJsonc(text)).toEqual(config);
  });

  it('refuses a deploy config with an open door, a door in the log phase or a wrong VPC list (RT-0781)', () => {
    const bad = (vars: Record<string, string>, extra: Record<string, unknown> = {}) => deployProblems(render(template, merge(overlay, { vars, ...extra })).config).join(' | ');
    expect(bad({ MCP_ACCESS_ENFORCE: 'mcp,cloud' })).toContain('lacks inspect, partner');
    expect(bad({ MCP_ACCESS_LOG: 'partner' })).toContain('log phase');
    expect(bad({ MCP_ACCESS_AUD: '' })).toContain('MCP_ACCESS_AUD is empty');
    expect(bad({ OPS_VPC_BINDINGS: '' })).toContain('OPS_VPC_BINDINGS');
    expect(bad({ PUBLIC_URL: 'http://localhost:8787' })).toContain('PUBLIC_URL');
    expect(bad({ BILLED_ORG: '' })).toContain('BILLED_ORG is empty');
    expect(bad({ BILLED_ORG: '  ' })).toContain('BILLED_ORG is empty');
    expect(bad({}, { account_id: null })).toContain('account_id');
  });
});
