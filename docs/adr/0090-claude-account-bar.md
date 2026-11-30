# ADR 0090: the owner's Claude account bar

Status: accepted (RT-0551, 2026-11-21). Builds on the second account setup (docs/SECOND_CLAUDE_ACCOUNT.md) and the
AI usage push (ADR 0066).

## Context
The owner runs cloud and machine work on two Claude accounts. Each account has a 5-hour and a 7-day usage limit and
a monthly bill. Until now, the owner could see the limits only in each machine's Claude Code status line. Only the
hub knew when it had paused an account after a 429. The billing date lived nowhere. The owner asked for one small bar
on every Request Tracking screen with these numbers per account. Nobody else may see it.

## Decision
- **Readings come from the machines.** Claude Code's status line already writes `~/.claude/rate-limits.json`.
  `agent/claude_limits_push.py` reads it through `capacity.read_limits` and runs from the watcher at most every
  5 minutes. It sends only a reading it has not sent before. Each machine names its account with
  `RT_CLAUDE_ACCOUNT` (`1` or `2`) or `~/.config/rt-watcher/claude-account`.
- **One ingest door with the existing bearer.** `POST /api/ingest/claude-limits` takes `RT_INGEST_TOKEN`, as the
  cost statement and AI usage pushes do. It validates the account (`1`/`2`), the percentages (0 to 1000; usage may
  pass 100 %) and the ISO times. It refuses a reading more than 10 minutes ahead of the hub's clock. It keeps a
  reading only when it is newer than the stored one, so a re-push or a second machine on the same account never
  moves the bar backwards (`stored: false, reason: 'stale'`).
- **Billing is set by the owner.** No API gives the billing date. The owner sets a day of the month and/or a date
  through `PATCH /api/owner/claude-accounts/:account`, from the bar's details. A date wins while it lies ahead.
  Otherwise the next occurrence of the day counts (on the last day of a shorter month). A past date with no day
  reads overdue.
- **Table `claude_accounts`** (migration 0086, additive) has one row per account: label, plan fallback, billing, the
  last reading and the machine that sent it.
- **Owner only, end to end.** `GET /api/owner/claude-accounts` and the PATCH live in their own sub-router
  (`src/routes/claudeAccounts.ts`), mounted ahead of the people API. It does the same origin check and sign-in. The
  service refuses every actor but the owner with 403, capture sessions included. The web shell renders the bar only
  for the owner and loads it as its own chunk, so other people never ask for the data. The response merges the
  reading with what the hub knows: plan, lane, lane now and `standby_cooldown_<account>`. It carries no URL, token
  or secret.
- **Warnings are computed on the hub.** A limit warns at 80 % and is critical at 95 %. A window that has reset
  since the reading is shown but no longer warns. Billing warns at 3 days or fewer and is critical at 1 day or
  fewer, or when overdue. A paused account is critical. A reading older than 6 hours is marked stale and stays
  shown. The account's level is the worst of its parts.
- **The bar stays out of the way.** It is fixed bottom-right, left of the assistant launcher. On phones it sits above
  the tab bar, and above the action dock when the request page shows one. It uses small text on a translucent
  card built from the existing tokens. It refreshes every 2 minutes and on focus. It collapses to a pill (highest
  7-day share, worst colour) or hides to a dot that keeps its colour. Each browser remembers the choice.

## Consequences
- An account used only on the web sends no readings; its limits show as unknown until a machine on it runs Claude
  Code with the watcher.
- A reading is only as fresh as the machine's last status line run. The stale mark says so instead of hiding it.
- The billing date must be kept right by hand when a plan changes.
