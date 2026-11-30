import type { Env } from '../env';
import type { Finding } from './healthCheck';
import { getSetting, setSetting } from './settings';

/**
 * Project knowledge must not go stale (RT-0376): the pre-review, the ops agent and cloud briefs read it. The self-check
 * reports an active project whose curated summary is empty or old, or whose repository snapshot lags the summary.
 * Low severity: it never escalates on its own; it shows in the snapshot the hub reads every 30 minutes.
 */

const DAY = 24 * 3600_000;
/** A summary nobody refreshed for this long is reported. */
export const SUMMARY_STALE_MS = 14 * DAY;
/** A snapshot this much older than the summary is reported (the watcher or a cloud session pushes snapshots). */
export const SNAPSHOT_LAG_MS = DAY;

export interface KnowledgeRow { id: string; summary_chars: number; summary_at: string | null; snapshot_at: string | null }

const time = (value: string | null): number => (value ? Date.parse(value) || 0 : 0);

/** Pure, for tests: one finding per project with empty, old or out-of-step knowledge. */
export function probeKnowledge(rows: KnowledgeRow[], now: number): Finding[] {
  const found: Finding[] = [];
  for (const row of rows) {
    const summaryAt = time(row.summary_at);
    const snapshotAt = time(row.snapshot_at);
    let detail = '';
    if (row.summary_chars === 0) detail = 'Chưa có tóm tắt dự án.';
    else if (summaryAt === 0) detail = 'Không rõ ngày cập nhật tóm tắt.';
    else if (now - summaryAt > SUMMARY_STALE_MS) detail = `Tóm tắt chưa cập nhật ${Math.round((now - summaryAt) / DAY)} ngày.`;
    else if (snapshotAt === 0 || summaryAt - snapshotAt > SNAPSHOT_LAG_MS) detail = 'Ảnh chụp mã nguồn cũ hơn tóm tắt hơn một ngày.';
    if (!detail) continue;
    found.push({ key: `knowledge_stale:${row.id}`, severity: 'low', title: `Kiến thức dự án ${row.id} cần làm mới`, detail, fixed: false });
  }
  return found;
}

export async function loadKnowledgeRows(env: Env): Promise<KnowledgeRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.id, LENGTH(COALESCE(k.summary, '')) AS summary_chars, k.summary_updated_at AS summary_at, k.snapshot_updated_at AS snapshot_at
       FROM projects p LEFT JOIN project_knowledge k ON k.project_id = p.id WHERE p.active = 1 ORDER BY p.id`,
  ).all<KnowledgeRow>();
  return results;
}

/** Lines appended to the self-check snapshot the models read; empty when all knowledge is fresh. */
export function knowledgeText(found: Finding[]): string {
  if (found.length === 0) return '';
  return ['', 'Kiến thức dự án cần làm mới (mức thấp):', ...found.map((f) => `- ${f.title}. ${f.detail}`)].join('\n');
}

/** Setting holding the keys reported by the previous run, so each stale project is logged once, not every 30 minutes. */
export const KNOWLEDGE_STALE_KEYS = 'knowledge_stale_keys';

/** Keys of `found` that were not reported last run; the stored set becomes this run's keys. */
export async function newKnowledgeFindings(env: Env, found: Finding[], at: string): Promise<Finding[]> {
  let previous: string[] = [];
  const stored = await getSetting(env, KNOWLEDGE_STALE_KEYS);
  if (stored) {
    try {
      const parsed: unknown = JSON.parse(stored);
      if (Array.isArray(parsed)) previous = parsed.map(String);
    } catch (error) {
      console.error(JSON.stringify({ event: 'knowledge_stale_keys_unreadable', error: String(error) }));
    }
  }
  await setSetting(env, KNOWLEDGE_STALE_KEYS, JSON.stringify(found.map((f) => f.key).sort()), at);
  return found.filter((f) => !previous.includes(f.key));
}
