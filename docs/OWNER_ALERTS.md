# Owner alerts: runbook and playbooks (RT-0866, ADR 0117)

Every signal that could reach the owner is classified by a playbook (`src/services/ownerAlerts.ts`, `PLAYBOOKS`).
The playbook decides the tier and the one line the toast says. The owner only hears about what really needs them;
everything the AI settles on its own without impact stays silent (logs only).

| Tier | What the owner gets |
|---|---|
| silent | Nothing. A structured log line only. |
| info | A read-once toast that hides itself after ~10 s ("Đã xong: …"). No push. |
| owner | A toast that stays until closed + a phone push. |
| high | Same as owner, plus a short tone in the web app (switchable per device on the "Ứng dụng & thông báo" page) and a push that stays on screen and vibrates. |

Toasts are read once per owner: shown means seen, they never come back on reload or in another tab. A toast that
asks the owner to act is withdrawn as soon as the owner acts on the request (or answers the decision). A "handling"
alert (the AI is on it) leaves an info "done" toast when its request is delivered, accepted, rejected or cancelled.

## owner_action
Trigger: a partner change or a session that calls the owner (`notify` with an action level). Urgent work (critical/high)
goes high tier. **Owner:** open the request and answer; the AI continues as soon as you do. One open toast per request.

## decision
Trigger: a decision ask outside the hub's autonomy (`askOwner`). **Owner:** pick one option on the decision card
(web request page or the Discord card in `rt-quyết-định`). The toast goes away when the ask is answered or replaced.

## incident
Trigger: an alert hook opens an incident. Critical → high tier, "AI is handling it" (no owner action). Warning → silent.
**AI playbook:** incident-investigation skill: collect evidence, `report_findings`, fix, verify on the running product,
deliver. The done toast appears when the request finishes.
**Runbooks (RT-1174):** an incident that matches one of 8 kinds (http_5xx, timeout, key_expired, sync_lag, db_slow, queue_backlog,
cert_expiry, backup_stale) is first checked by the hub with read-only steps (`src/services/runbooks.ts`); the owner notice above is
raised only if the recheck 5 minutes later still fails. Self-heal rate: MCP `get_runbook_report`.

## hub_watcher
Trigger: a working machine stopped checking in (`checkWatcher`). The hub already moves work to cloud.
**Owner:** only if the machine does not come back by itself, check its power and network. A done toast follows when it
reports again.

## hub_no_intake
Trigger: cloud dispatch has been off longer than setting `no_intake_alert_minutes` (default 30) and no watcher checks in (RT-1335).
Nothing takes due schedules (skip reason `cloud_off`). **AI playbook:** restart the iMac watcher, or `set_cloud_dispatch off=false`.
Meanwhile the standby round wakes the cloud for unblocker requests only (mark the watcher's own request "Gỡ chặn"). Owner: nothing.

## hub_late_work
Trigger (RT-1437, job `late_work`, every cron round): an approved incident (high/urgent bug, critical/blocker) nobody started
for `late_incident_alert_minutes` (default 30), whatever the cloud state; with cloud dispatch off, a due scheduled request
nobody holds `late_due_alert_minutes` (default 60) past due; a machine holding work in motion with no write on the request for
`machine_idle_release_minutes` (default 60): alerted once it has held it 15 minutes, its claim released once per stall
(event `machine_claim_released`). Knobs live in `set_dispatch_tuning`, `late_alert_until` is their expiry. One high toast per
round with new findings (it replaces the open one); a done toast when nothing is late. Each stall is alerted once (again after
a write, or a day later). **Owner:** check the iMac watcher (its sessions may sit on the account's 5-hour limit) or turn
cloud dispatch back on (`set_cloud_dispatch off=false`); the hub never changes `cloud_dispatch_off` or cost caps itself.

## hub_kiro_credit
Trigger (RT-1182, job `kiro_credit`, once a Vietnam day after 08:00): the Kiro (key 3) credit forecast for the cycle leaves
more than setting `kiro_surplus_alert` (`{"pct": 30, "until": ""}`, default 30 %, back to the default past `until`)
unused at its reset (the 1st). One owner toast + push per episode; the next report under the threshold leaves a done toast.
The daily report itself is in the log (`kiro_credit_report`), setting `kiro_credit_report` and `/api/metrics/ai` (`kiro`).
**AI playbook:** move more background work onto key 3 once its golden set holds (RT-1182 c). **Owner:** nothing.

## hub_slo
Trigger: the error budget burns fast (`checkSlo`). **AI playbook:** investigate and fix like an incident. Owner: nothing.

## hub_vault
Trigger: Vault secret rotation could not finish by itself. **Owner:** open Vault and issue a new secret id for the role
named in the toast.

## hub_call
Trigger: any other cron job that calls the owner (triage, health check, infra review, AI audit). **Owner:** do what the
toast names. A job's later non-call notice finishes the open toast with a done toast.

## hub_notice
Trigger: a hub event worth seeing once with nothing to do (RT-0888): a goal stopped (reached, budget exhausted,
expired) or the owner's weekly report was sent. Tier info, no request behind it, so the toast has no link; the e-mail
still goes out. **Owner:** nothing. **AI:** nothing; one toast per goal / ISO week (dedupe `goal_stop:<id>`,
`weekly_report:<week>`).
