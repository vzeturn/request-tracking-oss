#!/usr/bin/env node
// Puts the hub origin into the built assets (RT-1541). The committed web/public/cloud/* files name the hub only as
// __RT_PUBLIC_URL__; this renders it from vars.PUBLIC_URL of the generated wrangler.jsonc (pnpm config), so a deploy
// ships the overlay's origin and a local build (template only) ships http://localhost:8787.
//   node scripts/render-public.mjs                      render web/dist, then exit 1 when a placeholder is left
//   node scripts/render-public.mjs --check              only the check (pnpm run deploy runs it before the upload)
//   node scripts/render-public.mjs --file IN --out OUT  render one file (agent/hubsync/build.sh: /sync/bootstrap.sh)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT } from './hubUrl.mjs';
import { leftIn, PLACEHOLDER, publicUrlFor, renderDir, renderText } from './renderPublicCore.mjs';
import { parseJsonc } from './wranglerConfigCore.mjs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i === -1 ? '' : args[i + 1] ?? ''; };
const say = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));
const fail = (message) => { console.error(JSON.stringify({ event: 'render_public_failed', message })); process.exit(1); };

function origin() {
  const file = join(ROOT, 'wrangler.jsonc');
  if (!existsSync(file)) fail('wrangler.jsonc not found: render it first (pnpm config)');
  try {
    return publicUrlFor(parseJsonc(readFileSync(file, 'utf8')));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

const dist = join(ROOT, 'web', 'dist');
if (opt('--file')) {
  const out = opt('--out');
  if (!out) fail('--file needs --out');
  const text = renderText(readFileSync(opt('--file'), 'utf8'), origin());
  if (text.includes(PLACEHOLDER)) fail(`${out} still holds ${PLACEHOLDER}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  say('public_file_rendered', { out });
} else {
  if (!existsSync(dist)) fail('web/dist not found: build it first (pnpm build:web)');
  if (!args.includes('--check')) say('public_rendered', { url: origin(), files: renderDir(dist, origin()) });
  const left = leftIn(dist);
  if (left.length > 0) fail(`${PLACEHOLDER} left in web/dist: ${left.join(', ')}; nothing with it may ship`);
}
