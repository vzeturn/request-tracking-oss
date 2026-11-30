// Helpers of scripts/render-public.mjs (RT-1541): the files the hub serves to cloud sessions (web/public/cloud) are
// static assets and cannot read the Worker env, so they carry PLACEHOLDER and the build puts the hub origin in.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const PLACEHOLDER = '__RT_PUBLIC_URL__';
const ORIGIN = /^https?:\/\/[^/\s]+$/;

/** vars.PUBLIC_URL of a wrangler config as an origin without a trailing slash; anything else throws. */
export function publicUrlFor(config) {
  const url = String(config?.vars?.PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (!ORIGIN.test(url)) throw new Error(`vars.PUBLIC_URL of wrangler.jsonc is not an http(s) origin: "${url}"`);
  return url;
}

export const renderText = (text, url) => text.split(PLACEHOLDER).join(url);

function files(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
    .sort();
}
const rel = (dir, file) => relative(dir, file).split(sep).join('/');

/** Files under `dir` that still hold the placeholder, relative and sorted. */
export function leftIn(dir) {
  return files(dir).filter((file) => readFileSync(file).includes(PLACEHOLDER)).map((file) => rel(dir, file));
}

/** Renders, in place, every file under `dir` that holds the placeholder; returns those files. */
export function renderDir(dir, url) {
  const done = [];
  for (const file of files(dir)) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes(PLACEHOLDER)) continue;
    writeFileSync(file, renderText(text, url));
    done.push(rel(dir, file));
  }
  return done;
}
