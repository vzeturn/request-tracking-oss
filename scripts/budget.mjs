#!/usr/bin/env node
// Performance budget of the web build (RT-0318, M2). Runs after `vite build` in `pnpm deploy`; a breach stops the deploy.
// Budgets are gzipped bytes. "initial" = what index.html loads before the first paint (entry script, modulepreloads,
// stylesheets); "chunk" = any lazily loaded script. Lower a budget when a change makes room; raising one needs a reason
// in the commit message. web/dist/vendor (axe-core for the page-shot audit) is never loaded by the app.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const DIST = 'web/dist';
const KB = 1024;
const BUDGET = { initialJs: 240 * KB, initialCss: 30 * KB, chunkJs: 160 * KB };

const gz = (file) => gzipSync(readFileSync(join(DIST, file)), { level: 9 }).length;
const kb = (bytes) => `${(bytes / KB).toFixed(1)} kB`;

const html = readFileSync(join(DIST, 'index.html'), 'utf8');
const refs = (pattern) => [...html.matchAll(pattern)].map((m) => m[1].replace(/^\//, ''));
const initialJs = [...new Set([...refs(/<script[^>]+src="([^"]+\.js)"/g), ...refs(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)])];
const initialCss = refs(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+\.css)"/g);
const chunks = readdirSync(join(DIST, 'assets')).filter((f) => f.endsWith('.js')).map((f) => `assets/${f}`).filter((f) => !initialJs.includes(f));

const sum = (files) => files.reduce((total, file) => total + gz(file), 0);
const rows = [
  ['initial JS', sum(initialJs), BUDGET.initialJs, initialJs.join(', ')],
  ['initial CSS', sum(initialCss), BUDGET.initialCss, initialCss.join(', ')],
  ...chunks.map((file) => [`chunk ${file}`, gz(file), BUDGET.chunkJs, '']),
];

let breached = false;
for (const [name, size, budget, files] of rows) {
  const over = size > budget;
  breached ||= over;
  console.log(`${over ? 'OVER' : 'ok  '} ${name.padEnd(48)} ${kb(size).padStart(9)} / ${kb(budget)}${files && over ? `  (${files})` : ''}`);
}
if (initialJs.length === 0) {
  console.error('budget: no entry script found in index.html');
  process.exit(1);
}
if (breached) {
  console.error('\nPerformance budget exceeded: split the code (lazy routes, dynamic import) instead of raising the budget.');
  process.exit(1);
}
