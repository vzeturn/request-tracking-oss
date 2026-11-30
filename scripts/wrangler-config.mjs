#!/usr/bin/env node
// Renders wrangler.jsonc (git-ignored) from wrangler.template.jsonc and this deployment's private overlay (RT-1541).
// The repo holds no account id, domain, database id, Access audience or partner binding; they live in the overlay:
//   1. env RT_WRANGLER_OVERLAY       JSON(C) text or its base64 (how a cloud kit carries it)
//   2. env RT_WRANGLER_OVERLAY_FILE  path of a JSON(C) file
//   3. deploy/secrets/wrangler.overlay.jsonc of this checkout, then of the main checkout (for git worktrees)
// Without an overlay the template alone is rendered: enough for tests, `wrangler dev` and a first deploy of your own
// copy (docs/DEPLOY-CONFIG.md). Flags: --require-overlay (exit 1 with no overlay or a config unfit for the real hub),
// --quiet.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeOverlay, deployProblems, render } from './wranglerConfigCore.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OVERLAY = join('deploy', 'secrets', 'wrangler.overlay.jsonc');
const args = process.argv.slice(2);
const say = (event, fields = {}) => { if (!args.includes('--quiet')) console.info(JSON.stringify({ event, ...fields })); };
const fail = (message) => { console.error(JSON.stringify({ event: 'wrangler_config_failed', message })); process.exit(1); };

function mainCheckout() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return common ? dirname(common) : null;
  } catch {
    return null; // not a git checkout (an exported copy): only this folder is searched
  }
}

function findOverlay() {
  if (process.env.RT_WRANGLER_OVERLAY) return { source: 'env RT_WRANGLER_OVERLAY', overlay: decodeOverlay(process.env.RT_WRANGLER_OVERLAY) };
  const files = [process.env.RT_WRANGLER_OVERLAY_FILE, join(ROOT, OVERLAY)];
  const main = mainCheckout();
  if (main && main !== ROOT) files.push(join(main, OVERLAY));
  for (const file of files) {
    if (file && existsSync(file)) return { source: file === process.env.RT_WRANGLER_OVERLAY_FILE ? 'env RT_WRANGLER_OVERLAY_FILE' : OVERLAY, overlay: decodeOverlay(readFileSync(file, 'utf8')) };
  }
  return null;
}

let found;
try {
  found = findOverlay();
} catch (error) {
  fail(`the overlay cannot be read: ${error instanceof Error ? error.message : String(error)}`);
}
const required = args.includes('--require-overlay');
if (required && !found) fail(`no deployment overlay (env RT_WRANGLER_OVERLAY or ${OVERLAY}); this command acts on the real hub and will not run on the template`);
const { config, text } = render(readFileSync(join(ROOT, 'wrangler.template.jsonc'), 'utf8'), found?.overlay ?? null);
if (required) {
  const problems = deployProblems(config);
  if (problems.length > 0) fail(`the rendered config is unfit to deploy: ${problems.join('; ')}`);
}
writeFileSync(join(ROOT, 'wrangler.jsonc'), text);
say('wrangler_config_rendered', { overlay: found?.source ?? 'none (template only)' });
