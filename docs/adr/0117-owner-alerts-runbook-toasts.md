# ADR 0117: Owner alerts are runbook-backed, read-once toasts (RT-0866)

Date: 2026-11-23 · Status: accepted

## Context
Since ADR 0116 Discord carries only decision cards. Owner calls were a phone push per change plus `owner_notice` log
lines from the cron jobs; nothing told the owner what to do, nothing said when it was over, and a log line reached no one.
The owner asked (2026-11-23): an alert must come with an action from a runbook/playbook, the owner gets only how it is
handled and a read-once completion toast, only what they really need to know; what the AI handles without impact is not
announced. High-risk alerts should also make a sound.

## Decision
- One table `owner_alerts` (+ `owner_alert_reads` for read-once per owner), migration 0108.
- Every alert goes through `raiseOwnerAlert` with a playbook (`PLAYBOOKS`): tier silent/info/owner/high, phase
  handling/action/done, a runbook anchor in `docs/OWNER_ALERTS.md` and one line of what to do. Silent writes nothing.
- Dedupe per subject (`action:<id>`, `decision:<id>`, `incident:<id>`, `hub:<job>`): one open toast per subject.
- Action toasts settle when the owner acts (notify by the owner) or the decision is answered/replaced; handling toasts
  settle when the request finishes and leave an info done toast (cron job `owner_alerts`).
- Owner/high tiers push the phone (Web Push, high urgency); high sets `requireInteraction` and vibrate in the service
  worker and plays a short WebAudio tone in the open web app (per-device switch, localStorage).
- The web app shows unseen toasts (last 7 days, max 10) for owners only and marks them seen when shown.

## Consequences
- The per-change owner push of `notify` and the push of the decision card are replaced by the alert's push.
- Cron notices still log `owner_notice`; a call additionally raises `hub_*` alerts.
- Capture sessions cannot read alerts (not on their allowlist); partners and agents get an empty list.
