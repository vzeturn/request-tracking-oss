// Performance gate core (RT-1172): per-project budgets of perf/budgets.json against one measurement. Pure functions, no I/O.
export const METRICS = [
  { key: 'p95_ms', label: 'p95 latency', unit: 'ms' },
  { key: 'bundle_gz_kb', label: 'bundle (gzip)', unit: 'kB' },
  { key: 'slow_query_ms', label: 'slowest query', unit: 'ms' },
];

/** Problems of the budget file: every project needs the three keys, each a positive number or null (not applicable). */
export function validateBudgets(file) {
  const problems = [];
  const projects = file?.projects;
  if (!projects || typeof projects !== 'object') return ['perf/budgets.json has no "projects" object'];
  for (const [id, entry] of Object.entries(projects)) {
    for (const { key } of METRICS) {
      const v = entry?.[key];
      if (v !== null && !(typeof v === 'number' && Number.isFinite(v) && v > 0)) problems.push(`${id}.${key} must be a positive number or null`);
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry?.repo ?? '')) problems.push(`${id}.repo must be owner/name`);
  }
  return problems;
}

/**
 * Breaches of one measurement. A budgeted metric the measurement lacks is a breach too ("no figure" must not read as
 * "within budget"); a metric the budget marks null is ignored.
 */
export function evaluate(budget, measured) {
  const breaches = [];
  for (const { key, label, unit } of METRICS) {
    const limit = budget?.[key];
    if (limit === null || limit === undefined) continue;
    const value = measured?.[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) breaches.push({ metric: key, limit, value: null, reason: `${label}: no measurement (budget ${limit} ${unit})` });
    else if (value > limit) breaches.push({ metric: key, limit, value, reason: `${label} ${value} ${unit} is over the budget of ${limit} ${unit}` });
  }
  return breaches;
}

/** Body for POST /api/ingest/perf-breach. */
export const breachReport = (projectId, version, breaches) => ({ project_id: projectId, version, breaches: breaches.map((b) => b.reason) });
