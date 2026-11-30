// Safety checks before the deploy applies pending D1 migrations itself (RT-1530). The migration gate already proves WHICH
// migrations are pending; these checks decide whether applying them unattended is safe. (lock_timeout is Postgres only;
// D1 is SQLite, so the checks here are numbering and destructive statements.)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DESTRUCTIVE = /\b(DROP\s+TABLE|DROP\s+COLUMN|DELETE\s+FROM|TRUNCATE)\b/i;
const BACKUP_NOTE = /^\s*--\s*backup:\s*\S/im;

/** { ok, problems }: unique numbers in migrations/, every pending file present, destructive SQL only with a "-- backup:" note. */
export function migrationSafety(pending, dir = 'migrations') {
  const problems = [];
  const files = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f));
  // Only a number clash that involves a pending file matters: older applied pairs (e.g. 0123) are tracked by full name.
  const pend = new Set(pending);
  const seen = new Map();
  for (const f of files) {
    const n = f.slice(0, 4);
    if (seen.has(n) && (pend.has(f) || pend.has(seen.get(n)))) problems.push(`duplicate migration number ${n}: ${seen.get(n)} and ${f}`);
    seen.set(n, f);
  }
  for (const name of pending) {
    const path = join(dir, name);
    if (!existsSync(path)) { problems.push(`pending ${name} is not in ${dir}/`); continue; }
    const sql = readFileSync(path, 'utf8');
    const code = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    if (DESTRUCTIVE.test(code) && !BACKUP_NOTE.test(sql)) problems.push(`${name} has destructive SQL and no "-- backup: <verified backup>" note`);
  }
  return { ok: problems.length === 0, problems };
}
