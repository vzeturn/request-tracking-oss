#!/usr/bin/env node
// Public export (RT-1541): node scripts/public-export.mjs --out <empty dir outside the repo> [--check] [--init-git]
// Copies the tracked files of HEAD's working tree, rewritten by the private map, and fails while a forbidden name is left.
// The map (names to rewrite, names to refuse, extra excludes, licence holder) is private: deploy/secrets/public-export.map.jsonc,
// or RT_PUBLIC_EXPORT_MAP_FILE. docs/PUBLIC-EXPORT.md has the format.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { excluder, exportFile, mitLicense, readMap } from './publicExportCore.mjs';
import { parseJsonc } from './wranglerConfigCore.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const fail = (message) => { console.error(JSON.stringify({ event: 'public_export_failed', error: message })); process.exit(1); };

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const checkOnly = flag('--check');
const out = value('--out') ? resolve(value('--out')) : '';
if (!checkOnly) {
  if (!out) fail('--out <dir> is required (or --check to only scan).');
  if (!relative(root, out).startsWith('..')) fail('--out must be outside the repository.');
  if (existsSync(out) && readdirSync(out).length > 0) fail('--out must be empty: ' + out);
}
if (!flag('--allow-dirty') && execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() !== '') fail('The working tree has changes; commit them first (or --allow-dirty).');

const mapFile = process.env.RT_PUBLIC_EXPORT_MAP_FILE || join(root, 'deploy/secrets/public-export.map.jsonc');
if (!existsSync(mapFile)) fail('No export map at ' + mapFile + ' (see docs/PUBLIC-EXPORT.md).');
const map = readMap(readFileSync(mapFile, 'utf8'));
const config = parseJsonc(readFileSync(join(root, 'public-export.config.jsonc'), 'utf8'));
const excluded = excluder([...(config.exclude ?? []), ...map.exclude]);

const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
const report = { files: 0, excluded: 0, binary: [], dirty: [] };
for (const path of files) {
  const source = join(root, path);
  if (!existsSync(source) || !statSync(source).isFile()) continue; // deleted in the tree, or a submodule
  const result = exportFile(path, readFileSync(source), { rules: map.rules, forbidden: map.forbidden, excluded });
  if (!result) { report.excluded += 1; continue; }
  report.files += 1;
  if (result.binary) report.binary.push(result.path);
  if (result.hits.length > 0) report.dirty.push({ path: result.path, hits: result.hits });
  if (checkOnly) continue;
  const target = join(out, result.path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, result.data);
  chmodSync(target, statSync(source).mode & 0o777);
}
if (!checkOnly && map.licenseHolder && !existsSync(join(out, 'LICENSE'))) writeFileSync(join(out, 'LICENSE'), mitLicense(map.licenseHolder, new Date().getUTCFullYear()));

const left = report.dirty.reduce((n, f) => n + f.hits.reduce((m, h) => m + h.count, 0), 0);
console.log(JSON.stringify({ event: 'public_export', out: checkOnly ? null : out, files: report.files, excluded: report.excluded, binary: report.binary.length, forbidden_left: left, dirty_files: report.dirty.length }));
if (flag('--list-binary')) for (const path of report.binary) console.log('binary ' + path);
for (const file of report.dirty.slice(0, Number(value('--show') ?? 40))) console.error('forbidden ' + file.path + ' ' + file.hits.map((h) => h.count + 'x ' + h.sample).join(', '));
if (left > 0) process.exit(1);
if (!checkOnly && flag('--init-git')) {
  const git = (...a) => execFileSync('git', a, { cwd: out, stdio: 'inherit' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=Request Tracking', '-c', 'user.email=noreply@example.com', 'commit', '-q', '-m', 'Initial public release');
}
