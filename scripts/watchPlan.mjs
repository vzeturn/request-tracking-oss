// Canary windows per risk class (RT-1530). Risky keeps the pre-RT-1530 values; light and standard (a small code change,
// owner 29/11) are short and stop early; a window that ends without enough samples reruns as the risky one.
const PLANS = Object.freeze({
  light: Object.freeze({ gradualSeconds: 90, postMinutes: 3, earlyStopSamples: 20, intervalSeconds: 3, postIntervalSeconds: 3 }),
  risky: Object.freeze({ gradualSeconds: 300, postMinutes: 15, earlyStopSamples: null, intervalSeconds: 10, postIntervalSeconds: 30 }),
});

/** Light and standard get the short windows; anything else the risky ones. */
export const watchPlan = (risk) => (risk === 'light' || risk === 'standard' ? PLANS.light : PLANS.risky);

/** A light window that ended healthy without reaching its sample target proves too little: run the risky window. */
export const needsRiskyWindow = (result, plan) =>
  plan.earlyStopSamples != null && result.outcome === 'healthy' && !result.earlyStopped;
