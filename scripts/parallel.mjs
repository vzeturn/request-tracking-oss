// Small helpers of the deploy (RT-1530): concurrent stages that are all awaited, and the preflight list.
import { existsSync } from 'node:fs';

/**
 * Runs the named async tasks at once and waits for ALL of them, so a failure never leaves another process running
 * behind the deploy. A task resolves { ok, detail? } or throws (reported as a failed task).
 */
export async function runParallel(tasks) {
  const results = /** @type {Record<string, { ok: boolean, ms: number, detail?: string }>} */ ({});
  await Promise.all(Object.entries(tasks).map(async ([name, task]) => {
    const started = Date.now();
    try {
      const value = await task();
      results[name] = { ok: value?.ok === true, ms: Date.now() - started, ...(value?.detail ? { detail: value.detail } : {}) };
    } catch (error) {
      results[name] = { ok: false, ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) };
    }
  }));
  return { ok: Object.values(results).every((r) => r.ok), results };
}

export const WRANGLER_BIN = 'node_modules/wrangler/bin/wrangler.js';

/** Missing prerequisites by name; `hasToken` says whether RT_INGEST_TOKEN can be found (env or secrets file). */
export function preflight(env = process.env, exists = existsSync, hasToken = () => false) {
  const missing = [];
  if (!exists(WRANGLER_BIN)) missing.push('wrangler binary (run pnpm install)');
  if (!env.RT_INGEST_TOKEN?.trim() && !hasToken()) missing.push('RT_INGEST_TOKEN (env or deploy/secrets/RT_INGEST_TOKEN)');
  return missing;
}
