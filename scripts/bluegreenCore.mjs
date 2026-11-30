// Pure helpers of the blue-green deploy standard (docs/deploy-bluegreen.md, ADR 0153).
// No I/O here: scripts/bluegreen-deploy.mjs and scripts/deploy.mjs feed them what the CLIs print.

const READY_PATH = /ready/i;

function asList(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

/** Rules 1-2 of the standard, read from `fly config show --local` JSON. */
export function flyPreflight(config) {
  const problems = [];
  const warnings = [];
  const strategy = config?.deploy?.strategy ?? 'rolling';
  if (strategy !== 'bluegreen') problems.push(`deploy strategy is "${strategy}", must be "bluegreen" ([deploy] strategy = "bluegreen")`);
  for (const m of asList(config?.mounts)) {
    problems.push(`[mounts] ${m.source ?? m.destination ?? '?'}: bluegreen cannot start a second machine on a volume; move the data to Postgres/R2 or keep this app on rolling (exception in the per-app table)`);
  }
  const checks = [];
  for (const c of asList(config?.http_service?.checks)) checks.push(`http ${c.path ?? '/'}`);
  for (const s of asList(config?.services)) {
    for (const c of asList(s.http_checks)) checks.push(`http ${c.path ?? '/'}`);
    for (const _ of asList(s.tcp_checks)) checks.push('tcp');
  }
  for (const c of Object.values(config?.checks ?? {})) checks.push(c.type === 'tcp' ? 'tcp' : `http ${c.path ?? '/'}`);
  if (checks.length === 0) problems.push('no health check: bluegreen needs one ([[http_service.checks]] on a readiness path)');
  else if (!checks.some((c) => READY_PATH.test(c))) warnings.push(`no readiness check (path with "ready"); traffic may switch before the new machines can serve: ${checks.join(', ')}`);
  if (!config?.kill_timeout) warnings.push('kill_timeout not set: the old colour gets the 5s default to drain in-flight requests');
  return { ok: problems.length === 0, problems, warnings, checks };
}

const MARKER = /^\s*--\s*bluegreen-unsafe:\s*(\S.*?)\s*$/im;
// Comments and string literals in one left-to-right pass, so "--" inside a string or "'" inside a comment cannot confuse it.
const NOISE = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g;
// Statement and PL/pgSQL block boundaries, so DDL inside DO $$ ... $$ is read too.
const BOUNDARY = /;|\$[A-Za-z_]*\$|\bBEGIN\b|\bTHEN\b|\bELSE\b|\bLOOP\b/i;

function topLevelClauses(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function alterTableViolations(stmt) {
  const body = stmt.replace(/^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?\S+\s*/i, '');
  const found = [];
  for (const clause of topLevelClauses(body)) {
    if (/^DROP\s+(?!CONSTRAINT\b)/i.test(clause)) found.push('DROP COLUMN');
    else if (/^RENAME\b/i.test(clause)) found.push('RENAME');
    else if (/^ALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(clause)) found.push('ALTER COLUMN TYPE');
    else if (/^ALTER\s+(?:COLUMN\s+)?\S+\s+SET\s+NOT\s+NULL\b/i.test(clause)) found.push('SET NOT NULL');
    else if (/^ADD\s+(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|CHECK\b|FOREIGN\b|EXCLUDE\b)/i.test(clause)) {
      const plain = clause.replace(/\bIS\s+NOT\s+NULL\b/gi, '');
      const fills = /\bDEFAULT\b|\bGENERATED\b|\b(?:SMALL|BIG)?SERIAL\d?\b/i.test(plain);
      if (/\bNOT\s+NULL\b/i.test(plain) && !fills) found.push('ADD COLUMN NOT NULL without DEFAULT');
    }
  }
  return found;
}

/**
 * Rule 3 (expand/contract): a migration must leave the schema usable by the colour still serving.
 * Returns the contract-phase changes found; a "-- bluegreen-unsafe: <reason>" line accepts them.
 */
export function checkMigrationSql(sql) {
  const marker = MARKER.exec(sql)?.[1] ?? null;
  const clean = sql.replace(NOISE, (m) => (m.startsWith("'") ? "''" : ' ')).replace(/\s+/g, ' ');
  const found = [];
  for (const raw of clean.split(BOUNDARY)) {
    const stmt = raw.trim();
    if (!stmt) continue;
    if (/^DROP\s+(?:TABLE|SCHEMA|TYPE|DOMAIN|SEQUENCE)\b/i.test(stmt)) found.push('DROP TABLE/SCHEMA/TYPE/DOMAIN/SEQUENCE');
    else if (/^TRUNCATE\b/i.test(stmt)) found.push('TRUNCATE');
    else if (/^ALTER\s+TABLE\b/i.test(stmt)) found.push(...alterTableViolations(stmt));
    else if (/^ALTER\s+(?:VIEW|MATERIALIZED\s+VIEW|SEQUENCE|FUNCTION|PROCEDURE|SCHEMA|TYPE|DOMAIN)\b.*\bRENAME\b/i.test(stmt)) found.push('RENAME');
    else if (/^ALTER\s+TYPE\b.*\bDROP\s+ATTRIBUTE\b/i.test(stmt)) found.push('DROP COLUMN');
    else {
      const drop = /^DROP\s+(?:MATERIALIZED\s+VIEW|VIEW|FUNCTION|PROCEDURE)\s+(?:IF\s+EXISTS\s+)?([^\s(;,]+)/i.exec(stmt);
      if (drop) {
        const again = new RegExp(`\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:MATERIALIZED\\s+VIEW|VIEW|FUNCTION|PROCEDURE)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${escapeRe(drop[1])}(?![\\w.])`, 'i');
        if (!again.test(clean)) found.push(`DROP VIEW/FUNCTION ${drop[1]}`);
      }
    }
  }
  const violations = [...new Set(found)];
  return { violations, marker, safe: violations.length === 0 || marker !== null };
}

/** Downtime seen by the 1-second probe that runs while fly deploy switches colours. */
export function summarizeProbe(samples, intervalMs) {
  const failures = {};
  let failed = 0;
  let outages = 0;
  let longest = 0;
  let runStart = null;
  let firstFailure = null;
  const close = (end) => {
    longest = Math.max(longest, end - runStart);
    runStart = null;
  };
  for (const s of samples) {
    if (s.ok) {
      if (runStart !== null) close(s.at);
      continue;
    }
    failed++;
    const key = s.status ?? s.error ?? 'unknown';
    failures[key] = (failures[key] ?? 0) + 1;
    if (firstFailure === null) firstFailure = s.at;
    if (runStart === null) {
      runStart = s.at;
      outages++;
    }
  }
  if (runStart !== null) close(samples[samples.length - 1].at + intervalMs);
  return {
    samples: samples.length,
    failed,
    outages,
    longest_outage_ms: longest,
    first_failure_at: firstFailure === null ? null : new Date(firstFailure).toISOString(),
    failures,
  };
}

/** `wrangler versions upload` prints "Worker Version ID: <uuid>". */
export function parseUploadedVersion(stdout) {
  return /Worker Version ID:\s*([0-9a-f-]{36})/i.exec(stdout ?? '')?.[1] ?? null;
}

/** The version serving 100% now (from `wrangler deployments list --json`); a split left open is refused. */
export function stableWorkerVersion(deployments) {
  const latest = [...(deployments ?? [])].sort((a, b) => String(b.created_on).localeCompare(String(a.created_on)))[0];
  if (!latest) return { version: null, reason: 'no deployment found' };
  const versions = latest.versions ?? [];
  if (versions.length !== 1 || Number(versions[0].percentage) !== 100) {
    const split = versions.map((v) => `${v.version_id}@${v.percentage}%`).join(' ');
    return { version: null, reason: `the latest deployment splits traffic between ${versions.length} versions (${split}); finish it with wrangler versions deploy <id>@100% or roll it back first` };
  }
  return { version: versions[0].version_id, reason: '' };
}

/** Arguments for `wrangler versions deploy`: the new version at pct, the old one at the rest. */
export function gradualSpecs(newVersion, oldVersion, pct) {
  if (!Number.isInteger(pct) || pct < 1 || pct > 99) throw new Error(`gradual percentage must be 1 to 99, got ${pct}`);
  if (newVersion === oldVersion) throw new Error('new and old are the same version: nothing to roll out');
  return [`${newVersion}@${pct}%`, `${oldVersion}@${100 - pct}%`];
}

/** Value of the Cloudflare-Workers-Version-Overrides header that pins a request to one version. */
export function versionOverride(worker, versionId) {
  return `${worker}="${versionId}"`;
}

/** A Durable Object class added, renamed or deleted cannot go through versions upload: use the full deploy. */
export function needsFullDeploy(output) {
  const text = String(output ?? '');
  return /durable object/i.test(text) && /migrat|class|lifecycle/i.test(text);
}
