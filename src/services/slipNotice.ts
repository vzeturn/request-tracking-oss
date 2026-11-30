import type { Actor, Env } from '../env';
import type { Ctx } from './context';
import { notify } from './notify';

/**
 * Tells the requester when the planned date they were told moves later (RT-0234, ADR 0041): the date they plan around
 * is a commitment, so a slip is a milestone e-mail with the old and the new date and what it means for them. An earlier
 * date or a first date is recorded without mail. `told_planned_date` keeps the date last told, so each slip mails once.
 */

/** The scheduler, for a slip the nightly replan makes. */
export const SCHEDULER: Actor = { kind: 'owner', id: 'ai:scheduler', name: 'Trợ lý AI (xếp lịch)', source: 'web' };

/** Statuses in which the requester has been told a plan and is waiting on it. */
const COMMITTED = ['approved', 'in_progress'];
const DAY_MS = 86_400_000;
const viDate = (iso: string): string => iso.split('-').reverse().join('/');

export interface SlipRow { id: number; status: string; told: string | null; next: string | null }

/** Days the new date is later than the told one; 0 when it is not later or either date is missing. */
export function slipDays(told: string | null, next: string | null): number {
  if (!told || !next) return 0;
  const days = Math.round((Date.parse(next) - Date.parse(told)) / DAY_MS);
  return Number.isFinite(days) && days > 0 ? days : 0;
}

/**
 * Mails each committed request whose date slipped by at least `minDays`, and records the date now told. Rows that did
 * not slip far enough keep their told date, so small daily moves add up until they are worth a mail.
 */
export async function tellSlips(ctx: Ctx, rows: SlipRow[], minDays: number, why: string): Promise<number> {
  let told = 0;
  for (const row of rows) {
    if (!COMMITTED.includes(row.status) || !row.next) continue;
    if (!row.told) {
      await ctx.env.DB.prepare('UPDATE requests SET told_planned_date = ? WHERE id = ?').bind(row.next, row.id).run();
      continue;
    }
    const days = slipDays(row.told, row.next);
    if (days < minDays) continue;
    await ctx.env.DB.prepare('UPDATE requests SET told_planned_date = ? WHERE id = ?').bind(row.next, row.id).run();
    notify(ctx, row.id, `Ngày dự kiến xong lùi từ ${viDate(row.told)} sang ${viDate(row.next)}`, [
      `Lý do: ${why}`,
      'Bạn cần làm gì: không cần làm gì; nếu ngày mới ảnh hưởng đến công việc của bạn, nhắn trên yêu cầu để chủ dự án xem xét ưu tiên.',
    ].join('\n'), { level: 'milestone' });
    told += 1;
  }
  return told;
}

/** A context for cron jobs: notifications run alongside and are awaited by the caller through `pending`. */
export const systemCtx = (env: Env, pending: Promise<unknown>[]): Ctx => ({ env, actor: SCHEDULER, defer: (work) => { pending.push(work); } });
