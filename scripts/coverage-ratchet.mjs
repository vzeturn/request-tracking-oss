// Coverage ratchet: fails when a metric drops more than TOLERANCE points below coverage-baseline.json.
// `--update` raises the baseline to the current numbers and refuses to lower any metric.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const METRICS = ['lines', 'branches', 'functions', 'statements'];
const TOLERANCE = 0.1;
const SUMMARY = 'coverage/coverage-summary.json';
const BASELINE = 'coverage-baseline.json';

if (!existsSync(SUMMARY)) {
  console.error(`${SUMMARY} not found: run \`vitest run --coverage\` first.`);
  process.exit(2);
}
const total = JSON.parse(readFileSync(SUMMARY, 'utf8')).total;
const current = Object.fromEntries(METRICS.map((m) => [m, total[m].pct]));
const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : null;

if (process.argv.includes('--update')) {
  if (baseline) {
    const lowered = METRICS.filter((m) => current[m] < baseline[m]);
    if (lowered.length) {
      console.error(`Refusing to lower the baseline (${lowered.map((m) => `${m} ${baseline[m]} -> ${current[m]}`).join(', ')}).`);
      process.exit(1);
    }
  }
  const next = Object.fromEntries(METRICS.map((m) => [m, Math.max(current[m], baseline?.[m] ?? 0)]));
  writeFileSync(BASELINE, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Baseline written: ${JSON.stringify(next)}`);
  process.exit(0);
}

if (!baseline) {
  console.error(`${BASELINE} missing: run \`node scripts/coverage-ratchet.mjs --update\`.`);
  process.exit(2);
}
let failed = false;
for (const m of METRICS) {
  const drop = baseline[m] - current[m];
  const bad = drop > TOLERANCE;
  failed ||= bad;
  console.log(`${bad ? 'FAIL' : 'ok  '} ${m}: ${current[m]}% (baseline ${baseline[m]}%)`);
}
if (failed) {
  console.error(`Coverage fell more than ${TOLERANCE} pt below ${BASELINE}.`);
  process.exit(1);
}
