# ADR 0102: a third Claude account as Pro overflow, accounts as one list

Status: accepted (RT-0659, 2026-11-22). Builds on the two-account lanes (owner 2026-11-21), RT-0603 (quota order) and
ADR 0090 (account bar).

## Context
The hub knew two Claude accounts with hard-coded branches (`name === 'account-1' ? ... : ...`) in the lanes, the
dispatch-token lookup, the limit readings, the account bar and the cloud AI machine names. The owner adds a third
account on the Pro plan. Pro has a small usage window (`PLAN_CAPACITY.pro`: 2 sessions, 1 wake per round), so it must
not own a lane: a lane it cannot keep up with would stall that organisation, and giving it a lane would change which
work accounts 1 and 2 do.

## Decision
- **Accounts are one list.** `ACCOUNT_IDS = ['1', '2', '3']` in `src/services/accountLanes.ts`, `AccountName` derived
  from it. Env names: no suffix for account 1, `_<n>` for account n (`ROUTINE_FIRE_URL_3`, `ROUTINE_FIRE_TOKEN_3`,
  `ROUTINE_PLAN_3`, `ROUTINE_ORGS_3`, `CLOUD_DISPATCH_TOKEN_3`). Fire targets, token lookup (constant-time compare),
  readings, the account bar (`CLAUDE_ACCOUNTS`) and cloud AI machines (`cloud-a<n>`) all read that list.
- **Plan default per account.** Max for accounts 1 and 2, Pro for account 3 (`DEFAULT_PLANS`).
- **Account 3 is overflow.** Its default lane is empty. An account with an empty lane works every organisation, is
  ordered by quota like the others (most quota left first), and does not count as "another account ready" when a lane
  account decides whether to keep its lane: with account 1 paused, account 2 still takes every organisation.
- **No double wakes.** In a round, wakes made in the same pass by an account whose lane shares work with the overflow
  account are taken off the overflow account's slots, and its wakes off theirs. This applies only where an overflow
  account is involved, so two lane accounts behave exactly as before.
- **Own caps.** The overflow account's session cap is held against its own sessions (`dispatch_batches.account` and its
  waiters), in the cron round and in the event wake (`wakeOne`, where all wakes still starting count too).
- **Schema.** Migration 0095 rebuilds `claude_accounts` with `CHECK (account IN ('1', '2', '3'))`.

## Consequences
- A fourth account needs its id in `ACCOUNT_IDS`, its `DEFAULT_LANES` / `DEFAULT_PLANS` / `CLOUD_MACHINE` entries (the
  type checker asks for them), a CHECK migration and its secrets; no new branches.
- A lane account's cap still counts every session in its lane, including the overflow account's there, so overflow
  sessions can lower what a lane account wakes. This is conservative: it can under-wake, never over-wake.
- Sessions dispatched without a batch carry no account and do not count toward the overflow account's cap; routines
  always ask in batch mode.
- `ROUTINE_ORGS_3` set turns account 3 into a lane account with the usual lane rules.

## Amendment (2026-11-22): dedicated accounts 3 and 4
The owner narrowed the Pro accounts to one project each: account 3 works only StorePos, account 4 (added here) only
Request Tracking. `DEFAULT_PROJECTS` / `ROUTINE_PROJECTS_<n>` name an account's projects; `laneFor` returns a `Lane`
(`orgs`, `projects`, `skip`) used by dispatch, the cron round, the event wake and the session counts. A dedicated
account never takes another project. The other accounts skip a dedicated project only while its account is ready, so
a paused or held Pro account hands its project back instead of stalling it. Overflow (no organisations, no projects)
stays possible by setting `ROUTINE_PROJECTS_<n>` to an empty string. Migration 0096 lets `claude_accounts` hold '4'.
