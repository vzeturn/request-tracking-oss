import type { Env } from '../env';
import type { OpsClient } from '../ai/opsAgent';
import { judgeSignals, signalBlock } from '../ai/signalJudge';
import { dailyBudget, recordUsage } from './aiusage';
import { fileAlert, openIncidents, type AlertOutcome } from './alertHooks';
import { requestCode } from '../shared';
import { McpSession } from './mcpClient';
import { classifyTool, loadOpsChannel } from './opsChannel';
import { isFullAccess } from './fullAccess';
import { transportFor } from './opsTransport';
import { getSetting, setSetting } from './settings';
import { redact } from './evidence';
import { recordDeploy, recordSweep } from './hubLogs';
import { runLogSweep, type LogReport } from './logSweep';
import { runSentrySweep, type SentryReport } from './sentrySweep';

/**
 * The hub's signal sweep (RT-0484, ADR 0070). Every 30 minutes the hub reads the health-like tools (health, status,
 * alerts, errors, selftest) of each project's ops console itself, over MCP, without a model. When what they say has
 * changed (numbers and times aside), or every few hours anyway, a cheap model names the real problems, and each one
 * is filed through the alert path: one approved incident request per problem, repeats counted on it, settled by a
 * cloud session. A console the hub cannot read two sweeps running is itself an incident. No Discord anywhere.
 */

export const SIGNAL_SLOT_MS = 30 * 60_000;
/** Even when nothing changed, the judge looks again this often, so a problem whose incident was closed unfixed returns. */
export const REJUDGE_MS = 6 * 3600_000;
const SIGNAL_TOOL = /(health|status|alert|error|selftest)/i;
const MAX_TOOLS = 3;
const MAX_TOOL_TEXT = 2_500;
/** The hub checks itself (health_check, ADR 0060); its console is not swept. */
const SKIP = new Set(['request-tracking']);

interface SweepState { hash: string; judgedAt: number; failures: Record<string, number> }
export interface SignalReport { ran: boolean; read: string[]; unreachable: string[]; errors?: Record<string, string>; judged: boolean; filed: AlertOutcome[];
  /** RT-1012: the Fly log leg (logSweep.ts); absent when it is off (no FLY_METRICS_TOKENS or no watched app). */
  logs?: LogReport;
  /** RT-1168: the Sentry leg (sentrySweep.ts); absent when it is off (no SENTRY_AUTH_TOKEN) or read nothing. */
  sentry?: SentryReport }

interface Reading { project: string; ok: boolean; text: string }

async function readProject(env: Env, project: string, override: typeof fetch | undefined, fullAccess: boolean): Promise<Reading> {
  const channel = await loadOpsChannel(env, project);
  if (!channel) return { project, ok: true, text: '' };
  // The project's own transport (binding or plain fetch, RT-0607) unless a test hands one in.
  const fetcher = override ?? transportFor(env, project);
  // With full access (RT-0859) every tool whose name reads; otherwise the declared read tools. Never a write.
  const policy = { ...channel.policy, full_access: fullAccess };
  const readable = (name: string): boolean => classifyTool(policy, name) === 'read';
  try {
    const session = new McpSession(channel.mcpUrl, channel.token, fetcher);
    await session.open();
    const tools = (await session.tools())
      .filter((t) => readable(t.name) && SIGNAL_TOOL.test(t.name) && !(t.inputSchema?.required?.length))
      .slice(0, MAX_TOOLS);
    const parts: string[] = [];
    for (const tool of tools) {
      try {
        const result = await session.call(tool.name);
        parts.push(`## ${tool.name}${result.isError ? ' (lỗi)' : ''}\n${result.text.slice(0, MAX_TOOL_TEXT)}`);
      } catch (error) {
        parts.push(`## ${tool.name} (gọi thất bại)\n${redact(String(error), [channel.token]).slice(0, 300)}`);
      }
    }
    return { project, ok: true, text: parts.join('\n\n') };
  } catch (error) {
    const text = redact(String(error), [channel.token]).slice(0, 300);
    console.warn(JSON.stringify({ event: 'signal_console_unreachable', project, error: text }));
    return { project, ok: false, text };
  }
}

async function hashOf(text: string): Promise<string> {
  // Counts, times and ids change every sweep; only a change in what is said should wake the judge.
  const stable = text.replace(/\d+/g, '#');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stable));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readState(env: Env): Promise<SweepState> {
  const raw = await getSetting(env, 'signal_state');
  try {
    return raw ? { hash: '', judgedAt: 0, failures: {}, ...(JSON.parse(raw) as Partial<SweepState>) } : { hash: '', judgedAt: 0, failures: {} };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'signal_state_unreadable', error: String(error) }));
    return { hash: '', judgedAt: 0, failures: {} };
  }
}

/** Cron entry: once per 30-minute slot. */
export async function runSignalSweep(env: Env, now: number, client: OpsClient | null, fetcher?: typeof fetch, logFetcher?: typeof fetch): Promise<SignalReport> {
  const report: SignalReport = { ran: false, read: [], unreachable: [], judged: false, filed: [] };
  if (!(await setSetting(env, 'signal_slot', String(Math.floor(now / SIGNAL_SLOT_MS)), new Date(now).toISOString()))) return report;
  report.ran = true;
  const { results } = await env.DB.prepare(
    `SELECT o.project_id FROM project_ops o JOIN projects p ON p.id = o.project_id WHERE p.active = 1 ORDER BY o.project_id`,
  ).all<{ project_id: string }>();
  const projects = results.map((r) => r.project_id).filter((id) => !SKIP.has(id));
  const fullAccess = await isFullAccess(env);
  const readings = await Promise.all(projects.map((p) => readProject(env, p, fetcher, fullAccess)));
  const state = await readState(env);
  const pending: Promise<unknown>[] = [];
  const defer = (work: Promise<unknown>) => { pending.push(work.catch((e) => console.error(JSON.stringify({ event: 'signal_defer_failed', error: String(e) })))); };

  for (const r of readings) {
    if (r.ok) { delete state.failures[r.project]; if (r.text) report.read.push(r.project); continue; }
    report.unreachable.push(r.project);
    (report.errors ??= {})[r.project] = r.text.slice(0, 200);
    state.failures[r.project] = (state.failures[r.project] ?? 0) + 1;
    if (state.failures[r.project] === 2) {
      report.filed.push(await fileAlert(env, defer, r.project, {
        severity: 'warning', title: 'Hub không đọc được kênh vận hành (MCP) của dự án', tenant: '',
        text: `Hai lượt quét tín hiệu liên tiếp không kết nối được kênh vận hành.\nLỗi: ${r.text}\nKiểm tra console còn chạy, khoá trong handover_project còn đúng.`,
      }, now));
    }
  }

  const snapshot = readings.filter((r) => r.ok && r.text).map((r) => signalBlock(r.project, r.text)).join('\n\n');
  const hash = await hashOf(snapshot);
  const due = hash !== state.hash || now - state.judgedAt >= REJUDGE_MS;
  if (snapshot && due && client && (await dailyBudget(env, 'health', now)).ok) {
    // The judge sees what is already open, so the same problem lands on its incident instead of a new one (RT-0574).
    const open = await openIncidents(env, readings.filter((r) => r.ok && r.text).map((r) => r.project));
    const codes = new Map(open.map((o) => [requestCode(o.requestId), o]));
    const answer = await judgeSignals(client, env, snapshot, open.map((o) => ({ project: o.project, code: requestCode(o.requestId), signal: o.signal, title: o.title })));
    if (answer.usage) await recordUsage(env, 'health', answer.usage);
    if (answer.value) {
      report.judged = true;
      state.hash = hash;
      state.judgedAt = now;
      // Only projects whose output was in this snapshot: a block cannot raise an alert on another project (RT-0515).
      const known = new Set(readings.filter((r) => r.ok && r.text).map((r) => r.project));
      for (const p of answer.value.problems) {
        if (!known.has(p.project_id)) continue;
        const same = codes.get(p.same_as.trim().toUpperCase());
        report.filed.push(await fileAlert(env, defer, p.project_id, {
          severity: p.severity, title: p.title.slice(0, 150), tenant: p.tenant.trim(), signal: p.signal,
          ...(same && same.project === p.project_id ? { sameAs: same.requestId } : {}),
          text: `Hub phát hiện qua quét tín hiệu kênh vận hành (RT-0484).\nBằng chứng: ${p.evidence}`,
        }, now));
      }
    }
  }
  await setSetting(env, 'signal_state', JSON.stringify(state), new Date(now).toISOString());
  // RT-1012: the Fly log leg runs in the same slot; a failure here must not stop the console leg's bookkeeping below.
  try {
    const logs = await runLogSweep(env, defer, now, logFetcher);
    if (logs.apps.length || logs.skipped.length) { report.logs = logs; report.filed.push(...logs.filed); }
  } catch (error) {
    console.error(JSON.stringify({ event: 'log_sweep_failed', error: String(error) }));
  }
  // RT-1168: the Sentry leg, same slot and same rule: its failure never stops the bookkeeping below.
  try {
    const sentry = await runSentrySweep(env, defer, now, logFetcher);
    if (sentry.projects.length || sentry.skipped.length) { report.sentry = sentry; report.filed.push(...sentry.filed); }
  } catch (error) {
    console.error(JSON.stringify({ event: 'sentry_sweep_failed', error: String(error) }));
  }
  await Promise.all(pending);
  await recordSweep(env, now, report);
  await recordDeploy(env, now).catch((e) => console.error(JSON.stringify({ event: 'deploy_log_failed', error: String(e) })));
  console.info(JSON.stringify({ event: 'signal_sweep', read: report.read.length, unreachable: report.unreachable, judged: report.judged, filed: report.filed.filter((f) => f.request).length, log_apps: report.logs?.apps.length ?? 0, log_signals: report.logs?.signals ?? 0, muted: report.filed.filter((f) => f.note.startsWith('muted')).length }));
  return report;
}
