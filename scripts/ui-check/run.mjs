#!/usr/bin/env node
// UI check runner (RT-1050 slice E, ADR 0137): screenshots a running page at 3 viewports x light/dark, measures axe and
// Web Vitals, diffs against the hub's baseline, and posts everything to the hub (record_ui_check), which scores the
// pictures with AI vision and answers the verdict. The Worker cannot run a browser; this script can.
//
//   node scripts/ui-check/run.mjs --url https://app.example/page --project my-project --name home [options]
//
// Options: --request RT-0012  --rubric rubric.json  --out dir  --pixel-max-ratio 0.01  --viewports mobile,tablet,desktop
//          --schemes light,dark  --full-page  --no-hub  --update-baseline --reason "why the look changed"
//          --access-id-env NAME --access-secret-env NAME (names of env vars holding a Cloudflare Access service token;
//          defaults CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET; the values are never printed)
// Environment: RT_MCP_URL (e.g. https://rt.example/mcp/cloud) and RT_MCP_TOKEN (the cloud pass) for the hub.
// Exit code: 0 pass, 1 fail, 2 incomplete (a part did not run: not a pass), 3 the runner itself failed.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { decodePng } from './png.mjs';
import {
  DEFAULT_PIXEL_MAX_RATIO, SCHEMES, VIEWPORTS, combineVerdict, diffPixels, parseRubric, summariseAxe, summariseVitals, worstVerdict,
} from '../../src/services/uiCheck.ts';

const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const flags = new Set(['--full-page', '--no-hub', '--update-baseline']);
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

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Runs inside every page before its scripts: collects LCP, CLS (largest session window) and an INP-like latency. */
function vitalsProbe() {
  const v = { lcp: null, cls: 0, inp: null, error: null };
  window.__uiVitals = v;
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) v.lcp = e.startTime; })
      .observe({ type: 'largest-contentful-paint', buffered: true });
    let session = 0; let first = 0; let last = 0; let max = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.hadRecentInput) continue;
        if (session > 0 && e.startTime - last < 1000 && e.startTime - first < 5000) session += e.value;
        else { session = e.value; first = e.startTime; }
        last = e.startTime;
        if (session > max) max = session;
        v.cls = max;
      }
    }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.interactionId) v.inp = Math.max(v.inp ?? 0, e.duration);
    }).observe({ type: 'event', durationThreshold: 16, buffered: true });
    // Fallback measure: key press to the next frame, for interactions faster than Event Timing reports.
    addEventListener('keydown', (e) => {
      const t0 = e.timeStamp;
      requestAnimationFrame(() => setTimeout(() => { v.inp = Math.max(v.inp ?? 0, performance.now() - t0); }, 0));
    }, true);
  } catch (error) {
    v.error = String(error);
  }
}

class Hub {
  constructor(url, token, access) {
    this.url = url; this.token = token; this.access = access; this.seq = 0;
  }

  /** One tools/call; throws with the hub's error text (never the token). */
  async call(name, args) {
    this.seq += 1;
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}`, ...this.access },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.seq, method: 'tools/call', params: { name, arguments: args } }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Hub answered ${response.status} to ${name}: ${text.slice(0, 300)}`);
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

async function measureShot(browser, opts, viewport, scheme, axeSource, targetAccess) {
  const size = VIEWPORTS[viewport];
  const context = await browser.newContext({ viewport: size, colorScheme: scheme, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const notes = [];
  try {
    if (Object.keys(targetAccess).length > 0) {
      // The Access token goes to the page's own origin only, never to third-party hosts the page loads from.
      const origin = new URL(opts.url).origin;
      await context.route('**/*', (route) => {
        const request = route.request();
        return new URL(request.url()).origin === origin ? route.continue({ headers: { ...request.headers(), ...targetAccess } }) : route.continue();
      });
    }
    await context.addInitScript(vitalsProbe);
    const page = await context.newPage();
    const response = await page.goto(opts.url, { waitUntil: 'load', timeout: 45_000 });
    if (!response || !response.ok()) throw new Error(`Page answered ${response ? response.status() : 'nothing'}.`);
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch((error) => notes.push(`networkidle not reached: ${error.message.split('\n')[0]}`));
    await sleep(500);
    // Two Tab presses are the only interaction: enough for a latency sample, nothing that can change data.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await sleep(200);
    const vitals = await page.evaluate(() => ({ lcp: window.__uiVitals.lcp, cls: window.__uiVitals.cls, inp: window.__uiVitals.inp, error: window.__uiVitals.error }));
    if (vitals.error) notes.push(`vitals probe: ${vitals.error}`);
    const png = await page.screenshot({ type: 'png', fullPage: opts['full-page'] === true, animations: 'disabled', caret: 'hide' });
    let axe = null;
    let error = null;
    if (!axeSource) error = 'axe-core is not installed (pnpm install); accessibility not measured.';
    else {
      await page.evaluate(axeSource);
      const result = await page.evaluate(() => window.axe.run(document, { resultTypes: ['violations'] }));
      axe = { violations: result.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })) };
    }
    return { viewport, scheme, png, vitals: { lcp: vitals.lcp, cls: vitals.cls, inp: vitals.inp }, axe, error, notes };
  } finally {
    await context.close();
  }
}

/** Diffs a PNG against the hub's baseline: ratio and the baseline's sha, or nulls when there is none / no hub. */
async function pixelAgainstBaseline(hub, opts, shot) {
  if (!hub) return { diffRatio: null, baselineSha: null, note: 'no hub: no baseline to compare with' };
  const baseline = await hub.call('get_ui_baseline', { project: opts.project, page: opts.name, viewport: shot.viewport, scheme: shot.scheme, include_image: true });
  if (!baseline.exists) return { diffRatio: null, baselineSha: null, note: 'no baseline stored' };
  const diff = diffPixels(decodePng(shot.png), decodePng(Buffer.from(baseline.png_base64, 'base64')));
  return { diffRatio: diff.ratio, baselineSha: baseline.sha256, note: diff.sizeMismatch ? 'size differs from the baseline' : null };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  for (const required of ['url', 'project', 'name']) if (!opts[required]) throw new Error(`--${required} is required.`);
  const rubric = opts.rubric ? parseRubric(JSON.parse(readFileSync(opts.rubric, 'utf8'))) : null;
  const maxRatio = opts['pixel-max-ratio'] === undefined ? DEFAULT_PIXEL_MAX_RATIO : Number(opts['pixel-max-ratio']);
  if (!(maxRatio >= 0 && maxRatio <= 1)) throw new Error('--pixel-max-ratio must be 0-1.');
  const viewports = (opts.viewports ?? Object.keys(VIEWPORTS).join(',')).split(',').map((v) => v.trim());
  const schemes = (opts.schemes ?? SCHEMES.join(',')).split(',').map((v) => v.trim());
  for (const v of viewports) if (!(v in VIEWPORTS)) throw new Error(`Unknown viewport: ${v}.`);
  for (const s of schemes) if (!SCHEMES.includes(s)) throw new Error(`Unknown scheme: ${s}.`);
  if (opts['update-baseline'] && !(opts.reason && opts.reason.length >= 5)) throw new Error('--update-baseline needs --reason "why the look changed" (5+ characters).');

  const idName = opts['access-id-env'] ?? 'CF_ACCESS_CLIENT_ID';
  const secretName = opts['access-secret-env'] ?? 'CF_ACCESS_CLIENT_SECRET';
  const access = process.env[idName] && process.env[secretName]
    ? { 'CF-Access-Client-Id': process.env[idName], 'CF-Access-Client-Secret': process.env[secretName] } : {};
  const hubUrl = process.env.RT_MCP_URL;
  const hubToken = process.env.RT_MCP_TOKEN;
  const hub = opts['no-hub'] || !hubUrl || !hubToken ? null : new Hub(hubUrl, hubToken, access);
  if (!hub) console.log('No hub (--no-hub, or RT_MCP_URL / RT_MCP_TOKEN unset): nothing is compared or recorded; the verdict cannot be a pass.');

  let axeSource = null;
  try {
    axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
  } catch (error) {
    console.warn(`axe-core not found (${error.code ?? error.message}); accessibility will be reported as not run.`);
  }

  const out = resolve(opts.out ?? join('ui-check-out', opts.name));
  mkdirSync(out, { recursive: true });
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const shots = [];
  try {
    for (const viewport of viewports) {
      for (const scheme of schemes) {
        try {
          shots.push(await measureShot(browser, opts, viewport, scheme, axeSource, access));
          console.log(`captured ${viewport}/${scheme}`);
        } catch (error) {
          console.error(`${viewport}/${scheme} failed: ${error.message.split('\n')[0]}`);
          shots.push({ viewport, scheme, png: null, vitals: null, axe: null, error: error.message.split('\n')[0].slice(0, 280), notes: [] });
        }
      }
    }
  } finally {
    await browser.close();
  }

  const payloadShots = [];
  const local = [];
  for (const shot of shots) {
    let pixel = { diffRatio: null, baselineSha: null, note: 'no image' };
    if (shot.png) {
      writeFileSync(join(out, `${opts.name}-${shot.viewport}-${shot.scheme}.png`), shot.png);
      try {
        pixel = await pixelAgainstBaseline(hub, opts, shot);
      } catch (error) {
        pixel = { diffRatio: null, baselineSha: null, note: `baseline compare failed: ${error.message}` };
        console.error(pixel.note);
      }
    }
    const verdict = combineVerdict({
      pixelRatio: pixel.diffRatio, pixelMaxRatio: maxRatio, visionScore: null,
      axe: shot.axe ? summariseAxe(shot.axe.violations) : null, vitals: shot.vitals ? summariseVitals(shot.vitals) : null,
    });
    local.push({ viewport: shot.viewport, scheme: shot.scheme, sha256: shot.png ? sha256(shot.png) : null, pixel, vitals: shot.vitals, axe: shot.axe ? summariseAxe(shot.axe.violations) : null, error: shot.error, notes: shot.notes, local_verdict: verdict });
    payloadShots.push({
      viewport: shot.viewport, scheme: shot.scheme,
      ...(shot.png ? { png_base64: shot.png.toString('base64') } : {}),
      ...(pixel.diffRatio !== null ? { diff_ratio: pixel.diffRatio, baseline_sha256: pixel.baselineSha } : {}),
      ...(shot.axe ? { axe: shot.axe } : {}), ...(shot.vitals ? { vitals: shot.vitals } : {}), ...(shot.error ? { error: shot.error } : {}),
    });
  }

  let recorded = null;
  let verdict;
  if (hub) {
    recorded = await hub.call('record_ui_check', {
      project: opts.project, name: opts.name, url: opts.url, ...(opts.request ? { request: opts.request } : {}),
      ...(rubric ? { rubric: { criteria: rubric.criteria, pass_score: rubric.passScore } } : {}),
      pixel_max_ratio: maxRatio, baseline_updated: opts['update-baseline'] === true, shots: payloadShots,
    });
    verdict = recorded.verdict;
    // Baselines change only now, and only on the explicit flag: the verdict above was judged against the old ones.
    if (opts['update-baseline']) {
      for (const shot of shots.filter((s) => s.png)) {
        await hub.call('set_ui_baseline', {
          project: opts.project, page: opts.name, viewport: shot.viewport, scheme: shot.scheme, png_base64: shot.png.toString('base64'), reason: opts.reason,
        });
        console.log(`baseline set ${shot.viewport}/${shot.scheme}`);
      }
    }
  } else {
    verdict = worstVerdict(local.map((l) => l.local_verdict.verdict));
    if (verdict === 'pass') verdict = 'incomplete';
  }

  writeFileSync(join(out, 'report.json'), JSON.stringify({ url: opts.url, project: opts.project, name: opts.name, verdict, local, hub: recorded && { id: recorded.id, verdict: recorded.verdict, vision_cost_usd: recorded.vision_cost_usd, reasons: recorded.reasons } }, null, 2));
  console.log(`verdict: ${verdict}${recorded ? ` (hub run ${recorded.id}, vision cost ${recorded.vision_cost_usd.toFixed(4)} USD)` : ' (local only)'}`);
  for (const item of local) {
    console.log(`  ${item.viewport}/${item.scheme}: local ${item.local_verdict.verdict} parts=${JSON.stringify(item.local_verdict.parts)} axe=${item.axe ? item.axe.total : 'n/a'}(worst ${item.axe?.worst ?? '-'}) lcp=${item.vitals?.lcp ?? 'n/a'} cls=${item.vitals?.cls ?? 'n/a'} inp=${item.vitals?.inp ?? 'n/a'}`);
  }
  for (const reason of recorded?.reasons ?? []) console.log(`  - ${reason}`);
  console.log(`report: ${join(out, 'report.json')}`);
  return verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : 2;
}

main().then((code) => { process.exitCode = code; }, (error) => {
  console.error(`ui-check runner failed: ${error.message}`);
  process.exitCode = 3;
});
