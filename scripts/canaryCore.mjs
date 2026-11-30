// Pure parts of the post-release canary (RT-1175, ADR 0142): SLO verdict, previous-release pickers and the canary loop.
// scripts/canary.mjs wires them to real probes and to wrangler / flyctl; the tests inject fakes for every side effect.

export const DEFAULT_SLO = Object.freeze({
  /** Consecutive failed samples that trigger a rollback at once (a single blip never does). */
  consecutive_failures: 3,
  /** Failed share of all samples that triggers a rollback once `min_samples` were taken. */
  max_error_ratio: 0.1,
  min_samples: 10,
  /** Failures needed for the ratio rule, so one blip in a short window never triggers it. */
  min_failures: 3,
  /** p95 of the successful samples; 0 switches the latency SLO off. */
  p95_ms: 3000,
  /** The first samples hit a cold isolate/D1 connection, so they are dropped from the latency verdict. */
  warmup_samples: 1,
  /** A p95 over fewer samples is just the maximum, so the latency rule waits for this many warm samples. */
  p95_min_samples: 20,
  /** Samples over `p95_ms` needed for the latency rule: with 20 samples the p95 is the second slowest, so two blips
   * of a healthy version (RT-1313: the previous version answers 1 in 20 in about 5 s) must not roll a release back. */
  min_slow_samples: 3,
});

/** A sample is { ok, ms }. Returns { verdict: 'healthy' | 'breach', reasons }. Healthy means "no breach so far". */
export function evaluateSlo(samples, slo = DEFAULT_SLO) {
  const reasons = [];
  let streak = 0;
  for (let i = samples.length - 1; i >= 0 && !samples[i].ok; i -= 1) streak += 1;
  if (streak >= slo.consecutive_failures) reasons.push(`${streak} lần kiểm sức khoẻ thất bại liên tiếp (ngưỡng ${slo.consecutive_failures})`);
  const failed = samples.filter((s) => !s.ok).length;
  if (samples.length >= slo.min_samples && failed >= slo.min_failures && failed / samples.length > slo.max_error_ratio) {
    reasons.push(`Tỉ lệ lỗi ${(100 * failed / samples.length).toFixed(1)}% (${failed}/${samples.length}) vượt ${(100 * slo.max_error_ratio).toFixed(0)}%`);
  }
  const times = samples.slice(slo.warmup_samples ?? 0).filter((s) => s.ok).map((s) => s.ms).sort((a, b) => a - b);
  if (slo.p95_ms > 0 && times.length >= (slo.p95_min_samples ?? slo.min_samples)) {
    const p95 = times[Math.min(times.length - 1, Math.ceil(0.95 * times.length) - 1)];
    const slow = times.filter((ms) => ms > slo.p95_ms).length;
    if (p95 > slo.p95_ms && slow >= (slo.min_slow_samples ?? 1)) reasons.push(`p95 độ trễ ${Math.round(p95)} ms vượt ${slo.p95_ms} ms`);
  }
  return { verdict: reasons.length > 0 ? 'breach' : 'healthy', reasons };
}

/**
 * The Worker version to go back to: `deployments` is `wrangler deployments list --json` (each with `created_on` and
 * `versions: [{ version_id, percentage }]`). A rollback adds a deployment but no version, so the deployment history, not the
 * version list, says what production really ran: the target is the version of the deployment just before the newest one that
 * served `current` (A, B bad, back to A, C bad: the target for C is A, never B).
 */
export function pickWorkerPrevious(deployments, current) {
  const served = (d) => (d?.versions ?? []).filter((v) => v?.version_id && Number(v.percentage ?? 100) > 0).map((v) => v.version_id);
  const sorted = [...deployments].filter((d) => served(d).length > 0).sort((a, b) => Date.parse(b.created_on ?? 0) - Date.parse(a.created_on ?? 0));
  const at = sorted.findIndex((d) => served(d).includes(current));
  if (at === -1) return null;
  const earlier = sorted.slice(at + 1).find((d) => !served(d).includes(current));
  return earlier ? served(earlier)[0] : null;
}

/**
 * The Fly release to go back to: `releases` is `fly releases --json` (Version, Status, ImageRef). The target is the newest
 * complete release below `current` that has an image.
 */
export function pickFlyPrevious(releases, current) {
  const older = releases
    .filter((r) => Number.isInteger(r?.Version) && r.Version < current && r.ImageRef && /^(complete|succeeded)$/i.test(String(r.Status ?? 'complete')))
    .sort((a, b) => b.Version - a.Version);
  return older[0] ? { version: older[0].Version, image: older[0].ImageRef } : null;
}

export const currentFlyVersion = (releases) => releases.reduce((max, r) => (Number.isInteger(r?.Version) && r.Version > max ? r.Version : max), 0);

/**
 * Watches a fresh deploy. `probe()` returns { ok, ms }; `rollback(reasons)` goes back to the previous release (it throws when
 * it cannot); `report(event)` tells the hub. Returns the outcome; never throws for a breach, only for a failed rollback.
 */
export async function runCanary({ probe, sleep, now, rollback, report, minutes = 15, intervalSeconds = 30, slo = DEFAULT_SLO, earlyStopSamples = /** @type {number | null} */ (null) }) {
  const deadline = now() + minutes * 60_000;
  const samples = [];
  for (;;) {
    let sample;
    try {
      sample = await probe();
    } catch (error) {
      sample = { ok: false, ms: 0, error: error instanceof Error ? error.message : String(error) };
    }
    samples.push(sample);
    const decision = evaluateSlo(samples, slo);
    if (decision.verdict === 'breach') {
      let rolledBackTo;
      try {
        rolledBackTo = await rollback(decision.reasons);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await safeReport(report, { rolled_back: false, reasons: [...decision.reasons, `Rollback thất bại: ${message}`], samples: samples.length });
        throw new Error(`canary breach and rollback failed: ${message}`);
      }
      const reported = await safeReport(report, { rolled_back: true, rolled_back_to: rolledBackTo, reasons: decision.reasons, samples: samples.length });
      return { outcome: 'rolled_back', reasons: decision.reasons, samples: samples.length, reported, earlyStopped: false };
    }
    // RT-1530: a light release stops once enough warm samples are healthy (the warmup sample never counts).
    if (earlyStopSamples != null && samples.length - (slo.warmup_samples ?? 0) >= earlyStopSamples) {
      return { outcome: 'healthy', reasons: [], samples: samples.length, earlyStopped: true };
    }
    if (now() >= deadline) return { outcome: 'healthy', reasons: [], samples: samples.length, earlyStopped: false };
    await sleep(intervalSeconds * 1000);
  }
}

/** The rollback already happened: a hub that cannot be reached is logged and flagged in the result, never a reason to hide it. */
async function safeReport(report, event) {
  try {
    await report(event);
    return true;
  } catch (error) {
    console.error(JSON.stringify({ event: 'canary_report_failed', error: error instanceof Error ? error.message : String(error) }));
    return false;
  }
}
