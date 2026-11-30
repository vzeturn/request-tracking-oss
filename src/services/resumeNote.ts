import type { Env } from '../env';
import { untrusted } from '../ai/untrusted';

/**
 * The reason a request came back (RT-0964, measured 24/11): an owner wait answered by the hub (RT-0937) or by the iMac
 * is resumed through `set_waiting scheduled` with the decision as its note. The dispatch then parked the request under
 * its own "working" note, the decision was overwritten, and the next cloud session read only the old handoff ("cần chủ
 * quyết định") and asked the owner the same question again (RT-0932 three times in 15 minutes, RT-0825). The note in
 * place when the session is handed the request is now carried into its brief.
 *
 * RT-1546 (RT-1411, 28/11): a note is only overwritten when the cloud dispatch hands the request out. The iMac's claims
 * leave it in place, so the owner's answer of 27/11 stayed on RT-1411 for 28 hours and reached a cloud brief after the
 * work it decided had been done. A note that a session worked past (an agent's task, log, review, handoff or delivery
 * after it was written) is therefore left out, and a note that goes in says when it was written.
 */
export const RESUME_NOTE_MAX = 1200;

/** Events that write a request's scheduled note: their latest is when the note in place was written. */
export const NOTE_KINDS = ['waiting', 'answered', 'decision', 'owner_wait_auto_answered', 'health_fix', 'claim_released'];
/** An agent's event of one of these after the note shows a session worked the request past it. */
export const WORKED_KINDS = [
  'task_added', 'task_updated', 'work_logged', 'review', 'handoff', 'action:deliver', 'evidence_signed', 'file_added', 'investigation',
];
/** Calls this soon after the note still belong to the session that wrote it (its closing calls, as in wakeHygiene). */
export const NOTE_SLACK_MS = 5 * 60_000;

export interface ResumeNote { note: string; at: string }

interface NoteRow {
  status: string; waiting_on: string; waiting_note: string | null;
  /** When the note in place was written (latest NOTE_KINDS event); null when unknown. */
  note_at?: string | null;
  /** The latest agent work on the request (WORKED_KINDS event or handoff); null when none. */
  worked_at?: string | null;
}

/** The scheduled note that brought `id` back, unless it is the dispatcher's own park, another hold, or already worked past. */
export async function resumeNoteOf(env: Env, id: number, dispatchNote: string): Promise<ResumeNote> {
  const row = await env.DB.prepare(
    `SELECT r.status, r.waiting_on, r.waiting_note,
       (SELECT MAX(e.created_at) FROM events e WHERE e.request_id = r.id AND e.kind IN (SELECT value FROM json_each(?2))) AS note_at,
       (SELECT MAX(at) FROM (
          SELECT MAX(w.created_at) AS at FROM events w WHERE w.request_id = r.id AND w.actor_kind = 'agent'
            AND w.kind IN (SELECT value FROM json_each(?3))
          UNION ALL SELECT NULLIF(r.handoff_at, ''))) AS worked_at
     FROM requests r WHERE r.id = ?1`,
  ).bind(id, JSON.stringify(NOTE_KINDS), JSON.stringify(WORKED_KINDS)).first<NoteRow>();
  const held = noteIn(row, dispatchNote);
  if (held && row && worked(row)) {
    console.info(JSON.stringify({ event: 'resume_note_stale', request: id, note_at: row.note_at, worked_at: row.worked_at }));
    return { note: '', at: '' };
  }
  return { note: held, at: held ? row?.note_at ?? '' : '' };
}

const worked = (row: NoteRow): boolean => !!row.note_at && !!row.worked_at
  && Date.parse(row.worked_at) > Date.parse(row.note_at) + NOTE_SLACK_MS;

/** The scheduled note in place, unless it is the dispatcher's own park or another hold. */
function noteIn(row: NoteRow | null, dispatchNote: string): string {
  if (!row || row.status !== 'in_progress' || row.waiting_on !== 'scheduled') return '';
  const note = (row.waiting_note ?? '').trim();
  return !note || note.startsWith(dispatchNote) ? '' : note.slice(0, RESUME_NOTE_MAX);
}

export function resumeNoteFrom(row: NoteRow | null, dispatchNote: string): string {
  return row && worked(row) ? '' : noteIn(row, dispatchNote); // RT-1546: a session already worked the request after this note
}

/** The brief section for a resume note; empty when there is none. */
export function resumeNoteText(resume: string | ResumeNote): string {
  const { note, at } = typeof resume === 'string' ? { note: resume, at: '' } : resume;
  if (!note) return '';
  const written = at && !Number.isNaN(Date.parse(at)) ? `${new Date(at).toISOString().slice(0, 16)}Z` : '';
  return 'Why this request came back (the note it was resumed with; when it is a decision on an owner question, act on it and '
    + 'never put the same question to the owner again):\n'
    + (written
      ? `(written ${written}; if the comments or handoff since then, or a request it names, show it is already done, do not redo it)\n`
      : '')
    + untrusted('resume_note', note);
}
