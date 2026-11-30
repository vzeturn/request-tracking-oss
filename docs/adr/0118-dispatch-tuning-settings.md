# ADR 0118: Dispatch knobs are settings, not constants

- Status: accepted (2026-11-24, RT-0898)

## Context

The owner changes how hard the hub drives the cloud often: per-account session caps for a backlog week, sessions per
project, how soon long-running work jumps the queue, the self-deferral guard (RT-0897). Each change was a code constant,
so each needed a PR, golden eval and deploy, and a temporary change (a surge until Sunday) needed a hardcoded end date.

## Decision

- Hub-wide knobs live in the setting `dispatch_tuning` (JSON), read through `src/services/dispatchTuning.ts` and
  changed with the MCP tool `set_dispatch_tuning` (owner or agent:imac). Every field has a default in `DEFAULT_TUNING`;
  a missing, broken or out-of-range field keeps its default, so a bad write never stops dispatch.
- Per-account caps live in the existing per-account config (`set_account_config`): `sessions`, `fires` and `cap_until`.
  A cap with an end date reverts by itself to the plan's share from the tuning; no follow-up change is needed.
- `withAccountConfig` lays both on the env, so synchronous code (`fireTargets`) and async code (`loadTuning`) read the
  same values. Changes apply on the next 5-minute round.

## Consequences

- Temporary policies are data with an expiry, not code with a date.
- New dispatch knobs go into `DispatchTuning` with a default and a range, not into a new constant.
