// The hub origin for scripts (RT-1541): the repo names no deployment, so there is no domain default.
// Order: the env variable the script reads (RT_URL unless it names another), then PUBLIC_URL of this checkout's
// rendered wrangler.jsonc when it is an https origin (the private overlay set it). Neither: one clear error.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from './wranglerConfigCore.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HTTPS_ORIGIN = /^https:\/\/[^/\s]+$/;
const trim = (url) => String(url ?? '').trim().replace(/\/+$/, '');

/** PUBLIC_URL of a rendered wrangler.jsonc when it is an https origin, else ''. A config that does not parse throws. */
export function publicUrlOf(configText) {
  const url = trim(parseJsonc(configText)?.vars?.PUBLIC_URL);
  return HTTPS_ORIGIN.test(url) ? url : '';
}

/** The hub origin from `env[name]`, else from the config text; throws naming the variable when neither has one. */
export function resolveHubUrl(env, name, configText) {
  const fromEnv = trim(env[name]);
  if (fromEnv) return fromEnv;
  const fromConfig = configText ? publicUrlOf(configText) : '';
  if (fromConfig) return fromConfig;
  throw new Error(`${name} is not set and wrangler.jsonc has no https PUBLIC_URL: set ${name}=https://<hub host> or render the private overlay (pnpm config)`);
}

export function hubUrl(name = 'RT_URL', { env = process.env, root = ROOT } = {}) {
  const file = join(root, 'wrangler.jsonc');
  return resolveHubUrl(env, name, existsSync(file) ? readFileSync(file, 'utf8') : '');
}
