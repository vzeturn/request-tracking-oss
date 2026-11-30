# ADR 0167: Hub AI as owner proxy (decide + accept), zero-touch target 90%

- Status: accepted (2026-11-29, RT-1598 slice A). Extends ADR 0161 (hub self-accept) and ADR 0164 (waiting-owner sweep).
  The owner set the thresholds on 2026-11-29 in the runtime setting `hub_autonomy_thresholds`.

## Context

On 2026-11-29 the owner said that the hub AI is the owner's proxy. It decides and accepts as the owner would, and the
target is 90-95% of requests closed with no human touch.

That day six delivered requests were waiting on the owner. Each held a self-accept question that the waiting-owner
sweep had kept for the owner:

- photos from the PDA device;
- a real folio bill;
- a crawl scorecard that would only exist after the next crawl;
- a confirmation that only a third party could give;
- a test bill;
- a request that had been deployed, but whose auto-evidence said "no release linked" (RT-1593).

Auto-unblock answers were also recorded under the acting owner ("Chủ dự án"), so they counted as human touches.

## Decision

1. **A machine actor for auto-unblock answers.** `UNBLOCK_ACTOR` is "Hệ thống (mở khoá tự động)", of kind owner, so
   the answer behaves exactly as before. It is used in `resumeHubWaits` (workflow.ts), `unblockStmts` (work.ts)
   and `releaseScopeStmts` (workScopes.ts).
2. **The owner's thresholds** (`src/services/autonomyThresholds.ts`). The reader returns no thresholds, and so the
   behaviour from before RT-1598, in these cases: the setting is missing; it is not a JSON object; `until` is
   missing, invalid or past; or `acceptance_device_lines` is not a known rule. Each of these is logged as
   `autonomy_thresholds_ignored`. All thresholds apply only while owner mode (`ai_owner_mode_until`) runs.

   | Key | Owner value (2026-11-29) | In slice A |
   | --- | --- | --- |
   | `acceptance_device_lines` | `self_accept_with_7d_watch_auto_reopen` | **Enforced.** Rule form `self_accept_with_<1-30>d_watch[_auto_reopen]`. See points 3 and 4. |
   | `test_transactions` | `demo_customer_only` | A ground for real-data lines since RT-1624 (ADR 0172): demo entry + a delivery checked on the demo. |
   | `prod_customer_reads` | `masked_read_only_logged_no_export` | A ground for real-data lines since RT-1624 (ADR 0172): a logged masked read that returned data. The ops tool policies (ADR 0157/0159) still apply. |
   | `irreversible_customer_data` | `verified_backup_and_restore_test_max_1000_rows` | Recorded, not enforced. The hub does not run such operations; the KEPT list still stops wording such as "xoá dữ liệu" and "không có bản sao lưu". |
   | `external_messages` | `acme_partner_only` | **Honoured by construction.** The only new outward text is the partner-wait note, posted on the filing partner's own RT request. |
   | `vendor_terms` | `click_through_within_spend_cap` | Recorded, not enforced. Needs spend tracking (next slice). |
   | `account_sessions` | `vault_service_and_test_accounts_not_personal_not_sea` | Recorded, not enforced. Next slice. |
   | `scope_change` | `accept_if_le_20pct_hours_else_requote_owner` | Recorded, not enforced. Next slice. |
   | `spend_cap_vnd_month` | `5000000` | Recorded, not enforced. KEPT still sends any new money to the owner. |
   | `set_by`, `set_at`, `until` | `owner`, `2026-11-29T07:19:17.864Z`, `2026-12-31T16:59:59Z` | `until` is read. Past it, the hub has no thresholds. |

3. **Self-accept under the thresholds** (`selfAcceptPlan.ts` `proxy`, `selfAccept.ts`). Each remaining
   acceptance line is handled as follows:
   - **Owner-only text goes to the owner, as before.** `ownerOnlyText` covers the ADR 0123 KEPT list (new money,
     legal in the owner's name, irreversible data operations without a backup, passwords, owner_hold). It adds law,
     money charged to or refunded to a real customer, cards, customer personal data, real folios and bills, and
     secrets. A demo bill or a payment screen is not owner-only.
   - **`not_met`**: the owner's one-tap question, unchanged (the team reworks it).
   - **A line only the filing partner can give** (provider `partner`, not on site, on a partner-filed request) goes
     to `waiting_on = partner`. The note lists the lines, and the owner is not called.
   - **Incomplete evidence**: the hub gathers evidence and re-runs the AI check first, unchanged.
   - **Every other line is accepted** "theo owner mode với bằng chứng hiện có + theo dõi sau phát hành N ngày". This
     covers device, site, real-data, owner-provided and third-party lines, and partner lines on a request the owner
     filed. Each such line is waived on the `owner_mode` basis, using the same owner-only rule (`waiveAcceptance`
     opts, code only). The request is accepted and a `self_accept_watch` event is logged.
   - **The partner_check part**:
     - named for the AI hub: as in ADR 0161;
     - only the partner can give it: it goes to the partner;
     - otherwise: it is watched.
   - **The hub's own open question** (from before the thresholds) is planned again. It is accepted, sent to the
     partner, or asked again only when its text changed. No comment is posted while it is open.
   - **The owner is called** only when a line or the partner_check is owner-only.
4. **The post-release watch** (`src/services/proxyWatch.ts`, run at the end of each acceptance-sweep round) looks
   for three signs:
   - a post-release watch of the request that has regressed or been rolled back since the acceptance;
   - a partner comment after the acceptance that is not internal and is more than a thank-you;
   - a newer request of the same project that names the request's code.

   With auto-reopen on, the first sign reopens the request (to `submitted`), and the hub approves it again while
   owner mode runs. This logs `self_accept_watch_reopened`. When the watch date passes, it logs
   `self_accept_watch_done`. The state lives in events only: one start, then one end. Each round looks at up to 50
   watches from the last 31 days.
5. **The waiting-owner sweep with thresholds** (`waitingOwnerPlan.ts`):
   - wording about a device or site is no longer a hard stop for a self-accept question;
   - a question with partner, owner or site lines, or with a partner_check, is deferred to the self-accept re-plan
     (no pick);
   - a sensitive question stops for the owner;
   - `not_met` is reopened;
   - anything else is accepted.
6. **The "Triển khai" item of auto-evidence** (`autoEvidence.ts`). When no deploy is linked to the request, a
   deploy bundle of the same project whose commit the delivery names counts, together with that deploy's
   post-release watch. When no release reached RT at all, a delivery line that names `/health/version` and a SHA
   (e.g. `1.5.12+89d45ff`) is the deploy evidence, and the canary item is `na`.
7. **The daily zero-touch report** (`src/services/zeroTouch.ts`, returned as `zero_touch` by MCP
   `get_ai_growth`, with `zero_touch_days` 1-31, default 7). For each Vietnam day it gives:
   - the requests accepted that day;
   - how many of them had no human touch, and the share against the 90% target;
   - the split by worker, taken from the last deliverer (imac, cloud, hub, person, none);
   - the touched requests.

   A human touch is an event by a person (not an agent, system or hub actor), other than the creation event, up to
   the close. Old auto-unblock answers recorded under the owner count as machine events.

## Consequences

- The owner keeps only the hard stops: the KEPT list, owner-only text and owner_hold. Everything else is decided by
  the hub, sent to the partner, or watched.
- A wrong acceptance is caught only through the three watch signs. A problem that stays silent past the watch date
  is not caught.
- A partner wait has no timeout yet. A partner reply after it counts as `partner_replied`, so the next round asks
  the owner one tap, which the waiting-owner sweep then answers.
- The zero-touch report counts accepted requests only. A partner's own accept counts as a human touch, by the
  definition above.
- No migration. Without the setting, or once it expires, every planner behaves as it did before.

## Next

- **Slice B: the hub code lane end to end.** ADR 0165 says the hub never deploys or delivers. Proposal: after
  `code_full` merges, a deploy step runs the project's own repo gate (tests, migration gate, deploy, canary) from a
  session-less runner. The runner holds per-project deploy credentials from the kit and is never given money, auth,
  migration or infra classes. It verifies that `/health/version` reports the merge SHA and reads the project
  through the acceptance-runner ops tools. Then it delivers with numbered "where checked + what seen" verification
  lines. It sits behind `hub_code_deploy` (off by default, with an expiry), and any failure hands off to a session.
- **Enforce the other thresholds:**
  - test transactions on each project's demo customer or tenant only (needs a demo-tenant registry);
  - masked, read-only, logged production reads;
  - spend tracking against `spend_cap_vnd_month`, including vendor click-through terms;
  - scope-change re-quotes above 20% of the estimated hours;
  - vault-only service and test account sessions;
  - a verified backup and restore test before irreversible customer-data operations of at most 1000 rows.
- **Partner waits:** a timeout and a reminder.
- **Owner digest:** add the zero-touch line.
