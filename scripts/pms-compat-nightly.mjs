#!/usr/bin/env node
// Nightly PMS vs SEA compatibility check (RT-1136). Runs acme-pms tools/compat/run-compat.mjs against the CT_SEA_*
// databases (relay to sea-pms-ct-sql, docs: acme-pms docs/ops/compat-nightly.md) and posts the metadata-only report to
// the hub (/api/ingest/compat-report), which opens or updates one RT per mismatch fingerprint.
// Usage: node scripts/pms-compat-nightly.mjs [--pms-repo <dir>] [--pms none]   (PMS_REPO or ~/Projects/acme-pms by default)
// Env: RT_INGEST_TOKEN (bearer), RT_PUBLIC_URL (else PUBLIC_URL of the rendered wrangler.jsonc); CLOUD_TEST_SQL_*, COMPAT_PMS_URL/TOKEN pass through.
// Never prints a secret. Exit 0 pass/incomplete, 1 mismatch, 2 job or hub error.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hubUrl } from './hubUrl.mjs';

/** The report used when the job produced no file at all: still a reportable error, so a dead job is never silent. */
export function missingReport(exitCode, detail = '') {
  return {
    schema: 'sea-pms.compat/v1', status: 'error', summary: { compared: 0, matched: 0, matchRatio: 0 },
    alert: {
      shouldOpen: true, kind: 'job_error', severity: 'medium', fingerprint: 'no-report',
      title: 'PMS vs SEA compat job produced no report',
      body: [`run-compat exit ${exitCode ?? 'none'}${detail ? `: ${detail}` : ''}`],
    },
  };
}

export function main(argv, env, run = spawnSync, post = fetch) {
  const arg = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
  const repo = arg('--pms-repo', env.PMS_REPO || join(homedir(), 'Projects', 'acme-pms'));
  const dir = mkdtempSync(join(tmpdir(), 'compat-'));
  const out = join(dir, 'compat.json');
  const extra = arg('--pms') === 'none' ? ['--pms', 'none'] : [];
  const result = run('node', [join(repo, 'tools/compat/run-compat.mjs'), '--out', out, ...extra], { env, stdio: 'ignore', timeout: 25 * 60_000 });
  let report;
  try { report = JSON.parse(readFileSync(out, 'utf8')); } catch { report = missingReport(result.status, result.error ? result.error.code : ''); }
  rmSync(dir, { recursive: true, force: true });
  const token = env.RT_INGEST_TOKEN;
  if (!token) return Promise.resolve({ code: 2, line: 'RT_INGEST_TOKEN missing' });
  let hub;
  try { hub = hubUrl('RT_PUBLIC_URL', { env }); } catch (error) { return Promise.resolve({ code: 2, line: error.message }); }
  const url = `${hub}/api/ingest/compat-report`;
  return post(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(report) })
    .then((r) => (r.ok
      ? { code: report.status === 'mismatch' ? 1 : report.status === 'error' ? 2 : 0, line: `compat ${report.status}; hub HTTP ${r.status}` }
      : { code: 2, line: `hub HTTP ${r.status}` }))
    .catch((e) => ({ code: 2, line: `hub unreachable (${e.name})` }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { code, line } = await main(process.argv.slice(2), process.env);
  console.log(line);
  process.exit(code);
}
