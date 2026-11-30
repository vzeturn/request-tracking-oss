#!/usr/bin/env node
// Measurement of this repo for scripts/perf-gate.mjs (RT-1172): gzipped initial JS of web/dist (what scripts/budget.mjs
// budgets) as bundle_gz_kb, plus p95 and slowest query when perf-measure.extra.json (written by a load run) exists.
// Writes JSON to stdout. Run `pnpm build:web` first.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const DIST = 'web/dist';
const html = readFileSync(join(DIST, 'index.html'), 'utf8');
const refs = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g), ...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map((m) => m[1].replace(/^\//, ''));
if (refs.length === 0) { console.error('perf-measure: no entry script in web/dist/index.html'); process.exit(1); }
const bytes = [...new Set(refs)].reduce((sum, f) => sum + gzipSync(readFileSync(join(DIST, f)), { level: 9 }).length, 0);
const extra = existsSync('perf-measure.extra.json') ? JSON.parse(readFileSync('perf-measure.extra.json', 'utf8')) : {};
console.log(JSON.stringify({ ...extra, bundle_gz_kb: Math.round((bytes / 1024) * 10) / 10 }));
