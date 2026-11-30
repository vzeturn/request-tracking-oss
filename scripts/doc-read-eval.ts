/**
 * Document-reader golden set (RT-1684, ADR 0176): runs readDocument (the hub's real prompt, tool and escalation) over the
 * SYNTHETIC images of eval/doc-read and prints per-field accuracy per document type.
 *
 *   pnpm eval:doc-read:images                    # render the images first (gitignored)
 *   pnpm eval:doc-read [--only id1,id2] [--threshold 0.9] [--concurrency 3]
 *
 * Keys (never printed) are the document reader's own slots only: slot 1 from ANTHROPIC_API_KEY_EVAL, ANTHROPIC_API_KEY or
 * the file (ANTHROPIC_API_KEY_FILE, deploy/secrets/ANTHROPIC_API_KEY); slot 2 from ANTHROPIC_API_KEY_2 or
 * deploy/secrets/ANTHROPIC_API_KEY_2. The Kiro slot 3 is never offered (DOC_KEY_SLOTS). The database is an in-memory copy of
 * the migrations (usage rows land there and vanish), and the hub budget gate is off for the run.
 * Exit 0 when every gate of cases.json holds, 1 when one fails, 2 when the run cannot start (no key, missing images).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onKeyServed } from '../src/ai/client';
import { readDocument } from '../src/ai/docRead';
import type { Env } from '../src/env';
import { DOC_EVAL_FILE, formatDocReadReport, imageName, runDocReadEval, summariseDocRead } from '../src/eval/docReadEval';
import { fakeD1 } from '../test/d1';

const ROOT = join(import.meta.dirname, '..');
const DIR = join(ROOT, 'eval', 'doc-read');

class SetupError extends Error {}

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}

function readKey(names: readonly string[], file: string): string | undefined {
  for (const name of names) {
    const fromEnv = process.env[name]?.trim();
    if (fromEnv) return fromEnv;
  }
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || undefined : undefined;
}

function keyEnv(): Partial<Env> {
  const secrets = join(ROOT, 'deploy', 'secrets');
  const one = readKey(['ANTHROPIC_API_KEY_EVAL', 'ANTHROPIC_API_KEY'], process.env.ANTHROPIC_API_KEY_FILE ?? join(secrets, 'ANTHROPIC_API_KEY'));
  const two = readKey(['ANTHROPIC_API_KEY_2'], join(secrets, 'ANTHROPIC_API_KEY_2'));
  if (!one && !two) throw new SetupError('Anthropic key not configured (ANTHROPIC_API_KEY_EVAL, ANTHROPIC_API_KEY, ANTHROPIC_API_KEY_2 or deploy/secrets/)');
  return { ...(one ? { ANTHROPIC_API_KEY: one } : {}), ...(two ? { ANTHROPIC_API_KEY_2: two } : {}) };
}

/** An error message safe to print: anything shaped like a key is masked. */
const safeError = (text: string): string => text.replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1…');

async function main(): Promise<number> {
  const file = DOC_EVAL_FILE.parse(JSON.parse(readFileSync(join(DIR, 'cases.json'), 'utf8')));
  const only = arg('only')?.split(',').map((s) => s.trim()).filter(Boolean);
  const cases = only ? file.cases.filter((c) => only.includes(c.id)) : file.cases;
  if (!cases.length) throw new SetupError(`no case matches --only ${only?.join(',')}`);
  const threshold = arg('threshold');
  const thresholds = threshold ? { ...file.thresholds, field_accuracy: Number(threshold) } : file.thresholds;
  if (!(thresholds.field_accuracy >= 0 && thresholds.field_accuracy <= 1)) throw new SetupError('--threshold must be between 0 and 1');
  const missing = cases.map(imageName).filter((name) => !existsSync(join(DIR, 'images', name)));
  if (missing.length) throw new SetupError(`${missing.length} image(s) missing (${missing[0]}…): run pnpm eval:doc-read:images`);

  const env = { ...keyEnv(), DB: fakeD1(), AI_BUDGET_OFF: '1', ENVIRONMENT: 'eval' } as unknown as Env;
  const served = new Map<number, number>();
  onKeyServed((slot) => served.set(slot, (served.get(slot) ?? 0) + 1));
  process.stdout.write(`Document reader golden set · ${cases.length} case(s) · synthetic samples only\n`);
  const scores = await runDocReadEval({ ...file, cases }, (c) => {
    const base64 = readFileSync(join(DIR, 'images', imageName(c))).toString('base64');
    return readDocument(env, { base64, mediaType: 'image/jpeg' }, c.expected);
  }, Math.max(1, Number(arg('concurrency') ?? 3)));
  for (const s of scores) if (s.error) s.error = safeError(s.error);
  const summary = summariseDocRead(scores, thresholds);
  process.stdout.write(`${formatDocReadReport(summary, scores)}\n`);
  const slots = [...served.entries()].sort(([a], [b]) => a - b).map(([slot, n]) => `slot ${slot} × ${n}`);
  process.stdout.write(`Keys served: ${slots.length ? slots.join(', ') : 'no successful call'}\n`);

  const outDir = join(ROOT, 'eval', 'results');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(join(outDir, `doc-read-${stamp}.json`), `${JSON.stringify({ at: new Date().toISOString(), thresholds, summary, scores }, null, 2)}\n`);
  return summary.pass ? 0 : 1;
}

main().then((code) => process.exit(code), (error) => {
  process.stderr.write(`doc-read-eval: ${safeError(error instanceof Error ? error.message : String(error))}\n`);
  process.exit(error instanceof SetupError ? 2 : 1);
});
