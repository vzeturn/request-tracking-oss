#!/usr/bin/env node
// Migration gate of the deploy (RT-0728). The Worker's SQL assumes every migration in migrations/ is applied on the
// remote D1 (0105 added the alert lifecycle columns that every alert now writes), so `pnpm run deploy` refuses to ship
// while `wrangler d1 migrations list rt-db --remote` reports any migration not applied yet. Apply them first with
// `pnpm db:migrate`, then deploy. No override: a Worker ahead of its schema fails on every request that touches it.
//   node scripts/migration-gate.mjs     # exit 0 when nothing is pending, 1 otherwise (prints the pending names)
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DATABASE = 'rt-db';
const LIST = ['exec', 'wrangler', 'd1', 'migrations', 'list', DATABASE, '--remote'];

/**
 * Pending migration names in the output of `wrangler d1 migrations list --remote`: [] when it says there is nothing to
 * apply, null when the output is neither shape (an unknown wrangler wording must not read as "all applied").
 */
export function pendingFrom(stdout) {
  if (/No migrations to apply/i.test(stdout)) return [];
  if (!/Migrations to be applied/i.test(stdout)) return null;
  return [...new Set(stdout.match(/\b\d{4}_[A-Za-z0-9_-]+\.sql\b/g) ?? [])];
}

const listRemote = () => spawnSync('pnpm', LIST, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

/** { ok, pending, reason }. Fails closed: a list that cannot be read stops the deploy too. */
export function checkMigrations(list = listRemote) {
  const res = list();
  if (res.status !== 0) {
    return { ok: false, pending: [], reason: `wrangler d1 migrations list ${DATABASE} --remote exited ${res.status}: ${String(res.stderr ?? '').trim().slice(-300)}` };
  }
  const pending = pendingFrom(String(res.stdout ?? ''));
  if (pending === null) return { ok: false, pending: [], reason: 'could not read the pending migrations from wrangler output' };
  if (pending.length) return { ok: false, pending, reason: `remote D1 lacks ${pending.join(', ')}; run \`pnpm db:migrate\` first` };
  return { ok: true, pending: [], reason: 'every migration is applied on the remote D1' };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = checkMigrations();
  console.info(JSON.stringify({ event: result.ok ? 'migration_gate_ok' : 'migration_gate_failed', ...result }));
  process.exit(result.ok ? 0 : 1);
}
