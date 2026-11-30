import { describe, expect, it } from 'vitest';
import { retarget, runUiSpec, validateUiSpec, type UiPage } from '../src/services/acceptUiRun';
import type { PlaywrightSpec } from '../src/services/acceptanceChecks';

const HOSTS = ['pda.example.com', 'demo.example.com'];
const fast = { tries: 2, sleep: async () => {} };

function fakePage(over: Partial<UiPage> & { texts?: string[]; at?: string } = {}): UiPage & { calls: string[] } {
  const calls: string[] = [];
  let at = over.at ?? 'about:blank';
  return {
    calls,
    goto: over.goto ?? (async (url) => { calls.push(`goto ${url}`); at = url; return 200; }),
    click: over.click ?? (async (t) => { calls.push(`click ${t.selector ?? t.text}`); }),
    fill: over.fill ?? (async (s, v) => { calls.push(`fill ${s}=${v}`); }),
    hasText: over.hasText ?? (async (t) => (over.texts ?? []).some((x) => x.includes(t))),
    visible: over.visible ?? (async () => true),
    url: over.url ?? (() => at),
    blockedWrites: over.blockedWrites ?? (() => 0),
  };
}

const SPEC: PlaywrightSpec = {
  url: 'https://pda.example.com/login',
  steps: [{ action: 'goto', url: 'https://pda.example.com/menu' }, { action: 'click', selector: '#go' }, { action: 'expect_text', text: 'Xin chào' }],
};

describe('validateUiSpec', () => {
  it('accepts a spec on the project hosts and normalises it', () => {
    expect(validateUiSpec(SPEC, HOSTS)).toEqual(SPEC);
  });
  it('refuses foreign hosts, unknown actions, too many steps and sensitive fills', () => {
    expect(validateUiSpec({ ...SPEC, url: 'https://evil.example.org/' }, HOSTS)).toMatch(/url refused/);
    expect(validateUiSpec({ ...SPEC, steps: [{ action: 'goto', url: 'https://evil.example.org/x' }] }, HOSTS)).toMatch(/step 1: url refused/);
    expect(validateUiSpec({ ...SPEC, steps: [{ action: 'eval', text: 'x' }] }, HOSTS)).toMatch(/unknown action/);
    expect(validateUiSpec({ ...SPEC, steps: Array.from({ length: 21 }, () => ({ action: 'goto' })) }, HOSTS)).toMatch(/more than 20/);
    expect(validateUiSpec({ ...SPEC, steps: [{ action: 'fill', selector: 'input[type=password]', value: 'x' }] }, HOSTS)).toMatch(/sensitive/);
    expect(validateUiSpec({ ...SPEC, steps: [{ action: 'fill', selector: '#q', value: '123456', }, { action: 'fill', selector: '#otp', value: '1' }] }, HOSTS)).toMatch(/step 2: refuses/);
    expect(validateUiSpec({ ...SPEC, steps: [{ action: 'expect_visible' }] }, HOSTS)).toMatch(/needs a selector/);
    expect(validateUiSpec(null, HOSTS)).toBe('spec is not an object');
  });
});

describe('runUiSpec', () => {
  it('passes when every step holds and reports blocked writes', async () => {
    const page = fakePage({ texts: ['Xin chào bạn'], blockedWrites: () => 2 });
    const out = await runUiSpec(SPEC, HOSTS, page, fast);
    expect(out).toEqual({ status: 'pass', detail: '3 steps passed; 2 write request(s) blocked (read-only run)' });
    expect(page.calls).toEqual(['goto https://pda.example.com/menu', 'click #go']);
  });
  it('fails on a missing text, a shown negated text, an error status and a missing element', async () => {
    expect(await runUiSpec(SPEC, HOSTS, fakePage(), fast)).toEqual({ status: 'fail', detail: 'step 3: text "Xin chào" not shown' });
    const negated: PlaywrightSpec = { ...SPEC, steps: [SPEC.steps[0]!, { action: 'expect_text', text: 'Lỗi', negate: true }] };
    expect(await runUiSpec(negated, HOSTS, fakePage({ texts: ['Lỗi 500'] }), fast)).toEqual({ status: 'fail', detail: 'step 2: text "Lỗi" is shown but must not be' });
    expect(await runUiSpec(SPEC, HOSTS, fakePage({ goto: async () => 404 }), fast)).toMatchObject({ status: 'fail', detail: 'step 1: https://pda.example.com/menu answered 404' });
    const missing = fakePage({ click: async () => { throw new Error('Waiting for selector `#go` failed'); } });
    expect(await runUiSpec(SPEC, HOSTS, missing, fast)).toMatchObject({ status: 'fail', detail: 'step 2 (click): Waiting for selector `#go` failed' });
  });
  it('answers error on a dead host and not_run on a sign-in wall', async () => {
    expect(await runUiSpec(SPEC, HOSTS, fakePage({ goto: async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); } }), fast))
      .toMatchObject({ status: 'error', detail: 'step 1 (goto https://pda.example.com/menu): net::ERR_NAME_NOT_RESOLVED' });
    const wall = fakePage({ url: () => 'https://pda.example.com/login?next=/menu' });
    expect(await runUiSpec(SPEC, HOSTS, wall, fast)).toMatchObject({ status: 'not_run' });
  });
  it('fails when a step lands off the project hosts', async () => {
    const away = fakePage({ url: () => 'https://evil.example.org/x' });
    expect(await runUiSpec(SPEC, HOSTS, away, fast)).toEqual({ status: 'fail', detail: "step 1 left the project's hosts (evil.example.org)" });
  });
});

describe('retarget', () => {
  it('moves project-host URLs to the demo origin and keeps path and query', () => {
    const spec: PlaywrightSpec = { url: 'https://pda.example.com/a?x=1', steps: [{ action: 'goto', url: 'https://pda.example.com/b' }, { action: 'click', text: 'OK' }] };
    expect(retarget(spec, 'https://demo.example.com', ['pda.example.com'])).toEqual({
      url: 'https://demo.example.com/a?x=1', steps: [{ action: 'goto', url: 'https://demo.example.com/b' }, { action: 'click', text: 'OK' }],
    });
  });
});
