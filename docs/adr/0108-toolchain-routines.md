# ADR 0108: Routines per toolchain

Status: accepted (2026-11-22, RT-0667)

## Context
Every account wakes one routine whose environment installs every toolchain the projects use (.NET, Flutter, Go,
golangci-lint, templ, corepack). A session that only needs pnpm still waits for the whole setup, and the image grows
with each new SDK. The owner wants one environment and routine per toolchain group on each Claude account.

## Decision
1. `projects.toolchain` (migration 0103): `''`, `web`, `dotnet`, `flutter` or `go`; `''` = not known. Set through
   `save_project` (validated, `''` clears, omitted keeps), returned to staff by project reads.
2. The hub picks the routine by (account, toolchain) in `src/services/toolchains.ts` (`routineFor`):
   `ROUTINE_FIRE_URL_<TC>[_<n>]` + `ROUTINE_FIRE_TOKEN_<TC>[_<n>]`, with the suffix rule `accountEnv` already uses. When
   either is missing, or the work has no toolchain, the account's general routine is woken (fallback). The names are
   read dynamically, not declared one by one in `Env` (16 fields for 4 accounts × 4 toolchains).
3. Cron round: each wake of an account is for the next waiting request of its lane that has a free slot (the same
   per-project count that decides how many sessions to wake, `wakeSlots`) and that no earlier wake of the round was
   for, in `candidates()` order, and wakes that request's toolchain routine. Event wake: the event project's
   toolchain. Logs carry `toolchain` and `fallback`.
4. `/mcp/dispatch` takes an optional `toolchain` (lead.sh sends `RT_TOOLCHAIN`): non-empty hands out only requests of
   projects with that toolchain, in single, batch and `project_id` + wait mode (a wait on a project of another toolchain
   answers idle without waiting); empty or unknown keeps the old behaviour.
5. Everything that budgets an account stays per account: usage gates, 429 cool-down, plan capacity, lanes and
   dedicated projects. A toolchain routine spends its account's quota.

## Consequences
- Each toolchain routine is optional; with none configured the hub behaves exactly as before.
- A general-routine session may still take a toolchain project's request first; the toolchain session woken for it then
  finds nothing and ends. Accepted: it costs one short session, never a stuck request.
- Setting up a toolchain routine is manual per account (environment, routine, two Worker secrets);
  `docs/SECOND_CLAUDE_ACCOUNT.md` section "Routine theo toolchain (RT-0667)" lists the steps.
- Session start-up time before and after is measured on production by the lead, not here.
