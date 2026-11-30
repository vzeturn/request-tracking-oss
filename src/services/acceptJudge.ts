import { runAcceptModel, type AcceptRun, type AcceptTask } from '../ai/acceptCheck';
import type { OpsClient } from '../ai/opsAgent';
import type { JobRoute } from '../ai/models';
import type { Env } from '../env';
import { recordUsage, routeModel } from './aiusage';

/**
 * Cheap model first, strong model only when needed (ADR 0068). Round 1 always runs on the cheap tier
 * (`acceptCheck.simple`); round 2 (`acceptCheck.complex`) runs when round 1 gave no verdict, when a criterion is
 * ambiguous (`clear: false`), or when a hard request got a pass (a pass closes requests). Round 2's verdict replaces
 * round 1's; both rounds' usage is recorded with their own route.
 */

export interface Judged {
  /** The run whose verdict counts, with calls, cost and tool log summed over both rounds. */
  run: AcceptRun;
  firstModel: string;
  /** '' = no escalation; otherwise why (`unreadable`, `ambiguous: …`, `hard_pass`), with a suffix when it was skipped. */
  escalation: string;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Why round 1 is not enough, or '' when it is. */
export function escalationReason(first: AcceptRun, hard: boolean): string {
  const verdict = first.verdict;
  if (!verdict) return 'unreadable';
  const unclear = verdict.criteria.filter((c) => !c.clear);
  if (unclear.length) return clip(`ambiguous: ${unclear.map((c) => clip(c.criterion.replace(/\s+/g, ' '), 60)).join('; ')}`, 300);
  if (hard && verdict.overall === 'pass') return 'hard_pass';
  return '';
}

async function round(env: Env, client: OpsClient, routed: JobRoute, task: AcceptTask): Promise<AcceptRun> {
  const run = await runAcceptModel(client, routed.model, task, routed.kind === 'acceptCheck.complex' && !routed.downgraded);
  for (const usage of run.usage) await recordUsage(env, 'accept', usage, routed);
  return run;
}

export async function judge(env: Env, client: OpsClient, task: AcceptTask, hard: boolean, now: number): Promise<Judged> {
  const first = { run: await round(env, client, await routeModel(env, 'acceptCheck.simple', 'accept', now), task) };
  const reason = escalationReason(first.run, hard);
  if (!reason) return { run: first.run, firstModel: first.run.model, escalation: '' };
  const strong = await routeModel(env, 'acceptCheck.complex', 'accept', now);
  if (strong.downgraded || strong.model === first.run.model) {
    const why = strong.downgraded ? 'hết ngân sách' : 'cùng một mô hình';
    console.info(JSON.stringify({ event: 'accept_escalation_skipped', reason, why }));
    return { run: first.run, firstModel: first.run.model, escalation: `${reason} (bỏ qua: ${why})` };
  }
  const second = { run: await round(env, client, strong, task) };
  const final = second.run.verdict ? second.run : first.run.verdict ? first.run : second.run;
  const run: AcceptRun = {
    ...final,
    calls: first.run.calls + second.run.calls,
    costUsd: first.run.costUsd + second.run.costUsd,
    usage: [...first.run.usage, ...second.run.usage],
    tools: [...first.run.tools, ...second.run.tools],
    fileReads: first.run.fileReads + second.run.fileReads,
    fileReadUsd: first.run.fileReadUsd + second.run.fileReadUsd,
  };
  const escalation = second.run.verdict ? reason : `${reason} (mô hình mạnh không trả lời, giữ lượt đầu)`;
  if (!second.run.verdict) console.warn(JSON.stringify({ event: 'accept_escalation_no_verdict', reason, stop: second.run.stop }));
  return { run, firstModel: first.run.model, escalation };
}
