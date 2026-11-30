import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PUBLIC_URL, billedOrg, cloudCostConfig, compatProject, compatTexts, escapeRegExp, internalDomains, legacySystemNames,
  logSweepProjects, partnerName, publicHost, publicUrl, roadmapArtifactUrl, siteNote, testEmailDomain, uiReviewProjects,
} from '../src/deployment';
import { DEFAULT_LANES } from '../src/services/accountLanes';
import { deliveryPredicate } from '../src/services/evidenceDelivery';
import { buildType } from '../src/services/evidenceDeploy';
import { testEnv } from './d1';

/** RT-1541: src names no deployment; every identity value comes from a var with a neutral default. */

afterEach(() => vi.restoreAllMocks());

describe('deployment defaults (a copy with no vars)', () => {
  it('answers on localhost and bills nobody', () => {
    expect(publicUrl({})).toBe(DEFAULT_PUBLIC_URL);
    expect(publicHost({})).toBe('localhost');
    expect(billedOrg({})).toBe('');
    expect(testEmailDomain({})).toBe('test.localhost');
    expect(internalDomains({})).toEqual(['localhost']);
  });

  it('uses generic words and empty lists where the deployment would name something', () => {
    expect(partnerName({})).toBe('đối tác');
    expect(partnerName({}, 'en')).toBe('partner');
    expect(uiReviewProjects({})).toEqual([]);
    expect(logSweepProjects({})).toEqual([]);
    expect(compatProject({})).toBe('');
    expect(roadmapArtifactUrl({})).toBe('');
    expect(legacySystemNames({})).toEqual([]);
    expect(cloudCostConfig({})).toEqual({ billedFlyOrg: '', appProjects: [] });
    expect(Object.values(DEFAULT_LANES)).toEqual(['', '', '', '']);
  });

  it('has neutral compatibility texts and URLs under the default address', () => {
    const texts = compatTexts({});
    expect(texts.title).toBe('Báo cáo tương thích: lệch');
    for (const line of Object.values(texts)) expect(line).not.toMatch(/sea|acme|pms/i);
    expect(deliveryPredicate({})).toBe('http://localhost:8787/evidence/delivery/v1');
    expect(buildType(publicUrl({}))).toBe('http://localhost:8787/build/wrangler-deploy/v1');
  });

  it('reads blank vars (the template ships "") as unset', () => {
    const blank = { PUBLIC_URL: ' ', BILLED_ORG: ' ', PARTNER_NAME: '', TEST_EMAIL_DOMAIN: '', CLOUD_COST_CONFIG: '  ', COMPAT_ALERT_TITLE: '' };
    expect(publicUrl(blank)).toBe(DEFAULT_PUBLIC_URL);
    expect(billedOrg(blank)).toBe('');
    expect(partnerName(blank)).toBe('đối tác');
    expect(testEmailDomain(blank)).toBe('test.localhost');
    expect(cloudCostConfig(blank).appProjects).toEqual([]);
    expect(compatTexts(blank).title).toBe('Báo cáo tương thích: lệch');
  });
});

describe('deployment overrides', () => {
  it('takes the address, organisation, partner and test domain from the vars', () => {
    const env = testEnv({ PUBLIC_URL: 'https://hub.example/', BILLED_ORG: ' acme ', PARTNER_NAME: 'Acme', TEST_EMAIL_DOMAIN: 'QA.Example' });
    expect(publicUrl(env)).toBe('https://hub.example');
    expect(publicHost(env)).toBe('hub.example');
    expect(billedOrg(env)).toBe('acme');
    expect(partnerName(env)).toBe('Acme');
    expect(partnerName(env, 'en')).toBe('Acme');
    expect(testEmailDomain(env)).toBe('qa.example');
    expect(testEmailDomain(testEnv({ PUBLIC_URL: 'https://hub.example', TEST_EMAIL_DOMAIN: '' }))).toBe('test.hub.example');
    expect(deliveryPredicate(env)).toBe('https://hub.example/evidence/delivery/v1');
  });

  it('always counts the hub host as internal, next to the listed domains', () => {
    const env = testEnv({ PUBLIC_URL: 'https://hub.example', INTERNAL_DOMAINS: 'Corp.Example, .lan., hub.example' });
    expect(internalDomains(env)).toEqual(['corp.example', 'lan', 'hub.example']);
  });

  it('splits the project lists and lower-cases legacy names', () => {
    const env = testEnv({ UI_REVIEW_PROJECTS: 'shop-api, shop-web', LOG_SWEEP_PROJECTS: 'shop-api', LEGACY_SYSTEM_NAMES: 'OldPOS,Ledger', COMPAT_PROJECT: ' shop-api ', ROADMAP_ARTIFACT_URL: 'https://artifact.example/r ' });
    expect(uiReviewProjects(env)).toEqual(['shop-api', 'shop-web']);
    expect(logSweepProjects(env)).toEqual(['shop-api']);
    expect(legacySystemNames(env)).toEqual(['oldpos', 'ledger']);
    expect(compatProject(env)).toBe('shop-api');
    expect(roadmapArtifactUrl(env)).toBe('https://artifact.example/r');
  });

  it('uses the compatibility texts of the deployment', () => {
    expect(compatTexts(testEnv({ COMPAT_ALERT_TITLE: 'T', COMPAT_ALERT_INTRO: 'I', COMPAT_RERUN_HINT: 'R' }))).toEqual({ title: 'T', intro: 'I', rerun: 'R' });
  });

  it('fills {hub} in a deployment note, or uses the fallback', () => {
    expect(siteNote('Docker: {hub}/docker-host.sh, again {hub}', 'none', 'https://hub.example')).toBe('Docker: https://hub.example/docker-host.sh, again https://hub.example');
    expect(siteNote('', 'fallback {hub}', 'https://hub.example')).toBe('fallback https://hub.example');
    expect(siteNote(undefined, '', 'https://hub.example')).toBe('');
  });

  it('escapes a name for a RegExp', () => {
    expect(new RegExp(escapeRegExp('a.b(c)')).test('a.b(c)')).toBe(true);
    expect(new RegExp(escapeRegExp('a.b')).test('axb')).toBe(false);
  });

  it('parses CLOUD_COST_CONFIG into the billed Fly organisation and the app patterns, first match wins', () => {
    const config = cloudCostConfig(testEnv({ CLOUD_COST_CONFIG: JSON.stringify({ billed_fly_org: ' org-1 ', app_projects: [['^shop-api', 'shop-api'], ['^shop', 'shop-web']] }) }));
    expect(config.billedFlyOrg).toBe('org-1');
    expect(config.appProjects.map(([re, id]) => [re.source, id])).toEqual([['^shop-api', 'shop-api'], ['^shop', 'shop-web']]);
    expect(config.appProjects.find(([re]) => re.test('shop-api-worker'))?.[1]).toBe('shop-api');
    expect(cloudCostConfig(testEnv({ CLOUD_COST_CONFIG: '{"billed_fly_org": "org-1"}' }))).toEqual({ billedFlyOrg: 'org-1', appProjects: [] });
  });
});

describe('a bad CLOUD_COST_CONFIG', () => {
  for (const [name, raw] of [
    ['not JSON', '{nope'],
    ['not an object', '[1, 2]'],
    ['a non-string organisation', '{"billed_fly_org": 7}'],
    ['app_projects not an array', '{"app_projects": {"a": "b"}}'],
    ['a pair of the wrong shape', '{"app_projects": [["^a"]]}'],
    ['an empty project id', '{"app_projects": [["^a", " "]]}'],
    ['an invalid pattern', '{"app_projects": [["(", "p"]]}'],
  ] as const) {
    it(`is logged and read as empty: ${name}`, () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(cloudCostConfig(testEnv({ CLOUD_COST_CONFIG: raw }))).toEqual({ billedFlyOrg: '', appProjects: [] });
      expect(logged).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(logged.mock.calls[0]?.[0]))).toMatchObject({ event: 'cloud_cost_config_invalid' });
    });
  }
});
