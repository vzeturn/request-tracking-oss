import { compatProject, compatTexts } from '../deployment';
import { invalid, type Env } from '../env';
import type { Ctx } from './context';
import { fileAlert, type AlertOutcome } from './alertHooks';
import { setSetting } from './settings';
import { maskPii, part } from './logSignals';

/**
 * Nightly compatibility report of a new system against the legacy one it replaces (RT-1136, ADR 0070 amendment). The
 * job itself (run by scripts/pms-compat-nightly.mjs against the project's test databases) cannot run in the Worker, so it
 * posts the metadata-only report here, schema `<project>.compat/v1`. The project is the var COMPAT_PROJECT (unset: the
 * hub refuses every report) and the alert texts are COMPAT_ALERT_TITLE, COMPAT_ALERT_INTRO and COMPAT_RERUN_HINT. A mismatch or job error goes through fileAlert with the stable
 * signal key compat/<fingerprint>: the same mismatch updates one request instead of opening one each night, and a
 * clean night leaves the request to the alert lifecycle (quiet window). The last run is kept in the setting
 * compat_last_run so a silent job is visible.
 */
export const COMPAT_SETTING = 'compat_last_run';
const STATUSES = ['pass', 'mismatch', 'incomplete', 'error'];
/** `<project id>.compat/v1`: the report names its own project, which must be COMPAT_PROJECT. */
const SCHEMA = /^([a-z0-9][a-z0-9-]*)\.compat\/v1$/;

export interface CompatOutcome { status: string; filed: AlertOutcome | null }

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? maskPii(value).slice(0, max) : '';
}

export async function ingestCompat(env: Env, defer: Ctx['defer'], body: unknown, now = Date.now()): Promise<CompatOutcome> {
  const report = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const status = String(report.status ?? '');
  const project = compatProject(env);
  if (project === '') throw invalid('COMPAT_PROJECT chưa được đặt: hub không nhận báo cáo tương thích.');
  const schema = SCHEMA.exec(typeof report.schema === 'string' ? report.schema : '');
  if (schema?.[1] !== project || !STATUSES.includes(status)) throw invalid(`Not a ${project}.compat/v1 report.`);
  const summary = (report.summary && typeof report.summary === 'object' ? report.summary : {}) as Record<string, unknown>;
  const alert = (report.alert && typeof report.alert === 'object' ? report.alert : {}) as Record<string, unknown>;
  const at = new Date(now).toISOString();
  await setSetting(env, COMPAT_SETTING, JSON.stringify({ status, at, ratio: Number(summary.matchRatio) || 0, compared: Number(summary.compared) || 0 }), at);
  if (alert.shouldOpen !== true) return { status, filed: null };
  const fingerprint = part(String(alert.fingerprint ?? ''), 24) || 'run';
  const body_ = Array.isArray(alert.body) ? alert.body.slice(0, 20).map((l) => text(l, 300)).filter(Boolean) : [];
  const texts = compatTexts(env);
  const filed = await fileAlert(env, defer, project, {
    severity: alert.severity === 'high' ? 'critical' : 'warning',
    title: text(alert.title, 150) || texts.title,
    tenant: '',
    signal: `compat/${fingerprint}`,
    text: [texts.intro, ...body_, `Khoá gom lặp: compat/${fingerprint}`, texts.rerun].join('\n'),
  }, now);
  return { status, filed };
}
