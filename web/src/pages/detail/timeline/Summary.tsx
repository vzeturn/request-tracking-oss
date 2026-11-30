import type { CSSProperties, ReactNode } from 'react';
import {
  STAGES, STATE_INFO, autoAcceptAt, plainText, progressOf, resumeText, type RequestDetail,
} from '@shared';
import { Icon, type IconName } from '../../../components/Icon';
import { AiMark } from '../../../components/AiMark';
import { day, dayTime } from '../../../components/ui';
import './timeline.css';
import { Bi } from '../../../i18n/Bi';
import { both, t, type Key } from '../../../i18n';

interface Eta { text: ReactNode; hint: Key; tip?: string }

/** The best answer to "when will it be done", most certain source first. */
function etaOf(r: RequestDetail): Eta {
  if (r.closed_at) return { text: day(r.closed_at), hint: 'ts.closed', tip: dayTime(r.closed_at) };
  const auto = autoAcceptAt(r);
  if (auto) return { text: resumeText(auto), hint: 'ts.autoAccept', tip: dayTime(auto) };
  const eta = r.investigations[0]?.eta;
  if (eta) return { text: resumeText(eta), hint: 'ts.byInvestigation', tip: dayTime(eta) };
  if (r.planned_date) return { text: day(r.planned_date), hint: r.planned_by === 'ai' ? 'ts.aiPlanned' : 'ts.promised' };
  if (r.desired_date) return { text: day(r.desired_date), hint: 'ts.desired' };
  if (r.estimate_hours) return { text: <Bi k="ts.hoursWork" vars={{ n: r.estimate_hours }} />, hint: 'ts.effort' };
  return { text: <Bi k="ts.noEstimate" />, hint: 'ts.afterApproval' };
}

/** At most two short lines: the AI pre-review's summary when there is one, else the first sentence of the description. */
export function briefOf(r: Pick<RequestDetail, 'triage' | 'description' | 'title'>): { text: string; ai: boolean } {
  const clip = (text: string) => (text.length > 220 ? `${text.slice(0, 219).trimEnd()}…` : text);
  const ai = r.triage?.summary?.trim();
  if (ai) return { text: clip(ai.replace(/\s+/g, ' ')), ai: true };
  const plain = plainText(r.description ?? '').replace(/\s+/g, ' ').trim();
  const first = plain.match(/^.+?[.!?](\s|$)/)?.[0]?.trim() ?? plain;
  return { text: clip(first || r.title), ai: false };
}

function Fact({ icon, label, children, hint, tip, tone = '' }: {
  icon: IconName; label: Key; children: ReactNode; hint?: ReactNode; tip?: string; tone?: string;
}) {
  return (
    <div className={`tl-fact ${tone}`}>
      <dt><Icon name={icon} size={12} /><Bi k={label} /></dt>
      <dd data-tip={tip}><b>{children}</b>{hint && <small>{hint}</small>}</dd>
    </div>
  );
}

/**
 * The head of the request page: where the request is (four stages as a slim bar), whose move it is, what it waits on and
 * when it should be done, so the requester knows the answer before reading a single event.
 */
export function Summary({ request: r }: { request: RequestDetail }) {
  const { stage, state } = progressOf(r.status, r.waiting_on);
  const info = STATE_INFO[state];
  const index = STAGES.indexOf(stage);
  const closed = stage === 'closed';
  const stopped = state === 'rejected' || state === 'cancelled';
  // While the AI pre-review is still reading (RT-0159) the move is the AI's, not yet the owner's.
  const reading = r.intake === 'reading';
  const holder: ReactNode = reading ? <Bi k="ts.aiPre" ai /> : info.actor === 'partner' ? r.requester_name
    : <Bi k={info.actor === 'none' ? 'ts.noOne' : info.actor === 'owner' ? 'ts.owner' : 'ts.ai'} ai />;
  // The banner below carries the full note; here a short answer, the note on hover.
  const waiting: Key | null = reading ? 'ts.aiReads' : r.waiting_on ? `wait.${r.waiting_on}`
    : state === 'review' ? 'ts.ownerApproves' : state === 'checking' ? 'ts.youCheck' : state === 'needs_info' ? 'ts.moreInfo' : null;
  const eta = etaOf(r);
  const brief = briefOf(r);
  const pct = r.tasks_total ? Math.round((r.tasks_done / r.tasks_total) * 100) : 0;
  return (
    <section className={`card tl-summary by-${info.actor}`} aria-label={both('ts.label')}>
      <p className="tl-brief" data-testid="request-brief">{brief.ai && <AiMark />} {brief.text}</p>
      <div className="tl-progress" role="img" aria-label={`${t('ts.step', { n: index + 1 })}: ${t(`stage.${stage}`)}, ${t(`state.${state}`)}`}>
        {STAGES.map((s, i) => (
          <span key={s} className={`tl-step${i < index || (closed && !stopped) ? ' done' : ''}${i === index && !closed ? ' now' : ''}${stopped && i === index ? ' stop' : ''}`}>
            <span className="tl-seg" /><small aria-hidden="true">{t(`stage.${s}`)}</small>
          </span>
        ))}
      </div>
      <p className="tl-where">
        <span className="num muted"><Bi k="ts.step" vars={{ n: index + 1 }} /></span>
        <b><Bi k={`stage.${stage}`} /></b><span aria-hidden="true">·</span>
        <span className={`tl-state st-${state}`}><Bi k={`state.${state}`} /></span>
      </p>
      <dl className="tl-facts">
        <Fact icon="user" label="ts.holder" hint={<Bi k={reading ? 'ts.readingHint' : `stateHint.${state}`} ai />}>{holder}</Fact>
        <Fact icon="hourglass" label="ts.waiting" tone={r.waiting_on === 'partner' || state === 'checking' || state === 'needs_info' ? 'hot' : ''}
          hint={reading ? <Bi k="ts.minutes" /> : r.waiting_until ? <Bi k="ts.resumesAt" vars={{ at: resumeText(r.waiting_until) }} /> : undefined} tip={r.waiting_note || undefined}>
          <Bi k={waiting ?? 'ts.nobody'} ai />
        </Fact>
        <Fact icon="calendar" label={closed ? 'ts.ended' : 'ts.due'} hint={<Bi k={eta.hint} ai />} tip={eta.tip}>{eta.text}</Fact>
        <Fact icon="list" label="ts.tasks" hint={r.tasks_total ? <i className="tl-mini" style={{ '--pct': `${pct}%` } as CSSProperties} /> : <Bi k="ts.noTasks" />}>
          <span className="num">{r.tasks_done}/{r.tasks_total}</span>{r.tasks_total > 0 && <span className="muted num"> · {pct}%</span>}
        </Fact>
      </dl>
    </section>
  );
}
