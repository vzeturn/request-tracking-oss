#!/usr/bin/env node
// Demo crawler (RT-1407 slice 1, ADR 0152): signs in to each project's demo with a TEST account, visits the registry routes
// at desktop 1440x900 and mobile 390x844, measures Web Vitals, axe, console errors, design tokens and UX signals, covers or
// redacts data in the picture and posts one record per route to the hub (record_demo_crawl). Read-only: every non-GET
// request except the sign-in paths of the registry is aborted and WebSockets never reach the server.
//
//   node scripts/demo-crawl/run.mjs [--project pad-order] [--out dir] [--runner name] [--force] [--no-hub --spec spec.json]
// --force crawls even while the demo_growth crawl pause is on (a one-off check by hand).
//
// Hub: RT_MCP_URL + RT_MCP_TOKEN (+ RT_ACCESS_CLIENT_ID / RT_ACCESS_CLIENT_SECRET), else the "rt" server of ~/.claude.json
// (the iMac). Credentials: an env var named like the kit key, else get_cloud_kit pull of exactly the names the sign-in steps
// name (owner or iMac only). No value is ever printed, written or sent anywhere but the demo's own sign-in form.
// Exit code: 0 every demo crawled, 2 a sign-in or page failed, 3 the runner itself failed.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_MASK, DEMO_VIEWPORTS, LOGIN_ROUTE, isRequestAllowed, loginKeys, parseDemoSpec, redactSignature } from '../../src/services/demoCrawl.ts';
import { pageMetrics, redactText, vitalsProbe } from './page.mjs';
import { msToNextWindow, totp } from './totp.mjs';

const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** Console noise the crawler itself causes (aborted writes, mocked WebSockets): counted apart, not held against the product. */
const SELF_NOISE = /ERR_BLOCKED_BY_CLIENT|WebSocket|negotiat|signalr|HubConnection|EventSource/i;
/** A hub call with no answer is sent up to HUB_TRIES times, waiting 30 s, then 60 s. */
const HUB_TRIES = 3;
const HUB_RETRY_S = 30;

function parseArgs(argv) {
  const flags = new Set(['--no-hub', '--force']);
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    if (flags.has(arg)) { out[arg.slice(2)] = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
    out[arg.slice(2)] = value;
    i += 1;
  }
  return out;
}

function hubConfig() {
  if (process.env.RT_MCP_URL && process.env.RT_MCP_TOKEN) {
    const headers = { authorization: `Bearer ${process.env.RT_MCP_TOKEN}` };
    if (process.env.RT_ACCESS_CLIENT_ID && process.env.RT_ACCESS_CLIENT_SECRET) {
      headers['CF-Access-Client-Id'] = process.env.RT_ACCESS_CLIENT_ID;
      headers['CF-Access-Client-Secret'] = process.env.RT_ACCESS_CLIENT_SECRET;
    }
    return { url: process.env.RT_MCP_URL, headers };
  }
  const file = join(homedir(), '.claude.json');
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`No hub: RT_MCP_URL / RT_MCP_TOKEN unset and ${file} unreadable (${error.code ?? error.message}).`);
  }
  const rt = config.mcpServers?.rt;
  if (!rt?.url || !rt.headers) throw new Error(`No hub: ${file} has no mcpServers.rt with url and headers.`);
  return { url: rt.url, headers: rt.headers };
}

class Hub {
  constructor({ url, headers }) { this.url = url; this.headers = headers; this.seq = 0; }

  /**
   * One tools/call; throws with the hub's error text (never a header). A request that got no answer (a slow or dropped
   * upload) is sent again: the only write, record_demo_crawl, replaces the row of the same run, route and viewport.
   */
  async call(name, args) {
    this.seq += 1;
    const payload = JSON.stringify({ jsonrpc: '2.0', id: this.seq, method: 'tools/call', params: { name, arguments: args } });
    let response;
    for (let attempt = 1; ; attempt += 1) {
      try {
        response = await fetch(this.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...this.headers },
          body: payload,
        });
        break;
      } catch (error) {
        const why = `${error.message}${error.cause?.code ? ` (${error.cause.code})` : ''}`;
        if (attempt >= HUB_TRIES) throw new Error(`Hub unreachable on ${name} after ${attempt} tries: ${why}`);
        console.warn(`hub ${name}: ${why}; sending again in ${attempt * HUB_RETRY_S} s`);
        await sleep(attempt * HUB_RETRY_S * 1000);
      }
    }
    const raw = await response.text();
    if (!response.ok) throw new Error(`Hub answered ${response.status} to ${name}: ${raw.slice(0, 300)}`);
    const text = raw.startsWith('event:') || raw.startsWith('data:') ? raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('') : raw;
    let body;
    try {
      body = JSON.parse(text);
    } catch (error) {
      throw new Error(`Hub answer to ${name} is not JSON (${String(error)}): ${text.slice(0, 200)}`);
    }
    if (body.error) throw new Error(`Hub error on ${name}: ${body.error.message}`);
    const content = body.result?.content?.[0]?.text ?? '';
    if (body.result?.isError) throw new Error(`${name} refused: ${content.slice(0, 400)}`);
    return JSON.parse(content);
  }
}

/** Test-account values for the names the sign-in steps use: env first, then the kit. Kept in memory only. */
async function credentials(hub, project, keys) {
  const values = {};
  const missing = [];
  for (const key of keys) {
    if (process.env[key]) values[key] = process.env[key];
    else missing.push(key);
  }
  if (missing.length > 0 && hub) {
    const pulled = await hub.call('get_cloud_kit', { project_id: project, action: 'pull', names: missing });
    for (const key of missing) if (typeof pulled.secrets?.[key] === 'string' && pulled.secrets[key] !== '') values[key] = pulled.secrets[key];
  }
  const absent = keys.filter((k) => !values[k]);
  if (absent.length > 0) throw new Error(`No value for ${absent.join(', ')} (env or kit ${project}).`);
  return values;
}

/** Any credential value that slipped into an error text is blanked before the text is printed or sent. */
function scrub(text, creds) {
  let out = String(text).split('\n')[0];
  for (const value of Object.values(creds)) if (value.length >= 3) out = out.split(value).join('***');
  return out.slice(0, 280);
}

let lastTotpWindow = -1;

async function signIn(page, spec, creds) {
  for (const step of spec.login) {
    if ('goto' in step) await page.goto(spec.base_url + step.goto, { waitUntil: 'load', timeout: 45_000 });
    else if ('fill' in step) await page.locator(step.fill).first().fill(creds[step.key], { timeout: 20_000 });
    else if ('totp' in step) {
      const code = page.locator(step.totp).first();
      await code.waitFor({ timeout: 20_000 });
      // A second sign-in in the same 30 s window would reuse the code; wait for the next one.
      if (Math.floor(Date.now() / 30_000) === lastTotpWindow) await sleep(msToNextWindow() + 500);
      lastTotpWindow = Math.floor(Date.now() / 30_000);
      await code.fill(totp(creds[step.key]));
    } else if ('keypad' in step) {
      for (const ch of creds[step.keypad]) await page.getByRole('button', { name: ch, exact: true }).first().click({ timeout: 10_000 });
    } else if ('click' in step) {
      const target = page.locator(step.click).first();
      if (!step.optional) await target.click({ timeout: 20_000 });
      else {
        try {
          await target.waitFor({ state: 'visible', timeout: 8_000 });
        } catch (error) {
          if (error.name !== 'TimeoutError') throw error;
          continue; // an optional prompt (auto-submit, an MFA nudge) that did not show this time
        }
        await target.click({ timeout: 10_000 });
      }
    } else if ('wait_away' in step) await page.waitForURL((u) => !u.pathname.startsWith(step.wait_away), { timeout: 30_000 });
    else if ('wait_for' in step) await page.locator(step.wait_for).first().waitFor({ timeout: 20_000 });
  }
}

async function openContext(browser, spec, viewport) {
  const size = DEMO_VIEWPORTS[viewport];
  const mobile = viewport === 'mobile';
  const context = await browser.newContext({
    viewport: size, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile, colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  const state = { blocked: 0 };
  await context.route('**/*', (route) => {
    const request = route.request();
    if (isRequestAllowed(spec, request.method(), request.url())) return route.continue();
    state.blocked += 1;
    return route.abort('blockedbyclient');
  });
  // No handler call to connectToServer: the page's WebSockets talk to nothing, so no write can travel over them.
  await context.routeWebSocket(/.*/, () => {});
  await context.addInitScript(vitalsProbe);
  return { context, state, viewport };
}

function axeSummary(violations) {
  const out = { critical: 0, serious: 0, moderate: 0, minor: 0, rules: [] };
  for (const v of violations) {
    if (v.impact in out) out[v.impact] += 1;
    out.rules.push(v.id);
  }
  return out;
}

async function capture(slot, spec, route, axeSource, creds) {
  const page = await slot.context.newPage();
  const errors = [];
  let noise = 0;
  page.on('console', (m) => { if (m.type() === 'error') (SELF_NOISE.test(m.text()) ? noise += 1 : errors.push(m.text())); });
  page.on('pageerror', (e) => (SELF_NOISE.test(e.message) ? noise += 1 : errors.push(e.message)));
  const blockedBefore = slot.state.blocked;
  try {
    const response = await page.goto(spec.base_url + route.path, { waitUntil: 'load', timeout: 45_000 });
    if (!response) throw new Error('no answer');
    if (response.status() >= 400) throw new Error(`answered ${response.status()}`);
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {}); // live pages never go idle; load already passed
    await sleep(800);
    const loginPath = spec.login.find((s) => 'goto' in s)?.goto;
    if (loginPath && new URL(page.url()).pathname.startsWith(loginPath)) throw new Error('redirected to the sign-in page');
    const vitals = await page.evaluate(() => window.__demoVitals ?? null);
    let axe = null;
    if (axeSource) {
      await page.evaluate(axeSource);
      axe = axeSummary(await page.evaluate(async () => (await window.axe.run(document, { resultTypes: ['violations'] })).violations.map((v) => ({ id: v.id, impact: v.impact }))));
    }
    const measured = await page.evaluate(pageMetrics, spec.privacy === 'redact_text');
    if (spec.privacy === 'redact_text') await page.evaluate(redactText);
    const png = await page.screenshot({
      type: 'png', fullPage: false, animations: 'disabled', timeout: 20_000,
      mask: [...DEFAULT_MASK, ...spec.mask].map((s) => page.locator(s)), maskColor: '#C4C9D0',
    });
    return {
      viewport: slot.viewport, png,
      metrics: {
        lcp_ms: vitals?.lcp ?? null, cls: vitals?.cls ?? null, inp_ms: vitals?.inp ?? null, axe,
        console_errors: errors.length, console_signatures: errors.slice(0, 10).map(redactSignature), blocked_writes: slot.state.blocked - blockedBefore,
        self_noise: noise, ...measured,
      },
      error: null,
    };
  } catch (error) {
    // No picture on a failed page: it could show a state the masks were not made for.
    return { viewport: slot.viewport, png: null, metrics: { console_errors: errors.length }, error: scrub(error.message, creds) };
  } finally {
    await page.close();
  }
}

async function crawl(browser, hub, demo, opts, axeSource) {
  const spec = parseDemoSpec(demo.spec);
  const keys = loginKeys(spec.login);
  const creds = keys.length > 0 ? await credentials(hub, demo.project, keys) : {};
  const runId = randomUUID();
  const runner = (opts.runner ?? `imac-${hostname().split('.')[0]}`).replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 40);
  const dir = resolve(opts.out ?? join(tmpdir(), 'rt-demo-crawl'), demo.project, runId.slice(0, 12));
  mkdirSync(dir, { recursive: true });
  const post = async (record) => (hub ? hub.call('record_demo_crawl', { project: demo.project, run_id: runId, runner, ...record }) : null);
  const slots = [];
  const local = [];
  let failures = 0;
  try {
    for (const viewport of Object.keys(DEMO_VIEWPORTS)) {
      const slot = await openContext(browser, spec, viewport);
      slots.push(slot);
      if (spec.login.length === 0) continue;
      const page = await slot.context.newPage();
      try {
        await signIn(page, spec, creds);
      } catch (error) {
        const reason = scrub(error.message, creds);
        console.error(`${demo.project}: sign-in failed at ${viewport}: ${reason}`);
        await post({ route: LOGIN_ROUTE, login_ok: false, shots: [{ viewport, error: `sign-in failed: ${reason}` }] });
        return { project: demo.project, run: runId, login_ok: false, pages: 0, failed: 1 };
      } finally {
        await page.close();
      }
    }
    let pages = 0;
    for (const route of spec.routes) {
      const shots = [];
      for (const slot of slots) shots.push(await capture(slot, spec, route, axeSource, creds));
      for (const shot of shots) {
        if (shot.png) writeFileSync(join(dir, `${route.name}-${shot.viewport}.png`), shot.png);
        if (shot.error) failures += 1; else pages += 1;
        local.push({ route: route.name, viewport: shot.viewport, error: shot.error, metrics: shot.metrics });
        const m = shot.metrics;
        console.log(`${demo.project} ${route.name} ${shot.viewport}: ${shot.error ? `ERROR ${shot.error}` : `LCP ${Math.round(m.lcp_ms ?? 0)} ms, CLS ${(m.cls ?? 0).toFixed(3)}, axe ${m.axe ? m.axe.critical + m.axe.serious : '-'} serious+, console ${m.console_errors}, blocked writes ${m.blocked_writes}`}`);
      }
      await post({
        route: route.name, login_ok: true,
        shots: shots.map((s) => ({ viewport: s.viewport, png_base64: s.png ? s.png.toString('base64') : null, metrics: s.metrics, error: s.error })),
      });
    }
    return { project: demo.project, run: runId, login_ok: true, pages, failed: failures };
  } finally {
    for (const slot of slots) await slot.context.close();
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ project: demo.project, run: runId, runner, at: new Date().toISOString(), pages: local }, null, 2));
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const hub = opts['no-hub'] ? null : new Hub(hubConfig());
  let demos;
  if (hub) {
    const registry = await hub.call('get_demo_registry', opts.project ? { project: opts.project } : {});
    if (registry.crawl_paused && !opts.force) {
      console.log(JSON.stringify({ event: 'demo_crawl_paused', reason: registry.pause_reason }));
      return 0;
    }
    demos = registry.demos;
  }
  else if (opts.spec) demos = [{ project: opts.project ?? 'local', spec: JSON.parse(readFileSync(opts.spec, 'utf8')), enabled: true }];
  else throw new Error('--no-hub needs --spec file.json (a registry entry spec) to know what to crawl.');
  demos = demos.filter((d) => d.enabled);
  if (demos.length === 0) throw new Error('No enabled demo in the registry.');
  let axeSource = null;
  try {
    axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
  } catch (error) {
    console.warn(`axe-core not found (${error.code ?? error.message}); accessibility is reported as not run.`);
  }
  let pw;
  try {
    pw = require('@playwright/test');
  } catch {
    pw = require('playwright');
  }
  const browser = await pw.chromium.launch();
  const results = [];
  try {
    for (const demo of demos) {
      try {
        results.push(await crawl(browser, hub, demo, opts, axeSource));
      } catch (error) {
        console.error(`${demo.project}: crawl failed: ${String(error.message).split('\n')[0].slice(0, 300)}`);
        results.push({ project: demo.project, login_ok: null, pages: 0, failed: 1, error: String(error.message).split('\n')[0].slice(0, 300) });
      }
    }
  } finally {
    await browser.close();
  }
  console.log(JSON.stringify({ event: 'demo_crawl_done', results }));
  return results.some((r) => r.failed > 0 || r.login_ok === false) ? 2 : 0;
}

main().then((code) => process.exit(code), (error) => {
  console.error(`demo crawl runner failed: ${String(error.message).split('\n')[0]}`);
  process.exit(3);
});
