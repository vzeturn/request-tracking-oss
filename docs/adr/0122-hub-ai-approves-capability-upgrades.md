# ADR 0122: Hub AI files and approves its own capability upgrades

- Status: accepted (2026-11-24, RT-1041, owner order: "AI Hub được toàn quyền quyết định tạo các rt nâng cấp năng lực
  khẩn cấp cho nó cũng như cloud AI và dự án"). Extends ADR 0029 (AI loop), ADR 0067 (missing permission) and ADR 0121.

## Context

Work stalled with `waiting_on = 'hub'` and no blocker: the hub, a cloud session or a project lacked a capability (a
tool, an MCP channel, a console operation, a check, an integration) and nothing was building it. The only door for the
AI to propose an upgrade was `ai_self`, which always waits for the owner, and the weekly self-improve run (≤ 4 per
week). Keys (ADR 0057/0121) and permissions (ADR 0067) already had self-approved doors; capabilities did not.

## Decision

- New origin `ai_upgrade`. `createRequest` approves it at once when filed with `approveNow`
  (decided_by "AI hub (nâng cấp năng lực)", note citing this ADR). Like `ai_grant`, the pre-review never lowers its
  priority nor sends questions to a requester, and the AI never rejects it.
- New service `capabilityUpgrade.requestUpgrade` and MCP tool `request_upgrade` (target `hub` | `cloud` → built on
  `request-tracking`; `project` → the named project). It files through `fileProposal` (duplicate check: an open request
  with the same or a similar title is reused), priority high or urgent, marked "Gỡ chặn". With a blocked request it parks
  that request on the hub with the upgrade as `waiting_blocked_by`, revokes its cloud pass and raises the blocker lane;
  `resumeHubWaits` makes it due again when the upgrade is delivered.
- Guard: `tierOf` keeps money, legal, secrets, destructive operations, physical steps and autonomy pause with the owner:
  such an upgrade is filed with `owner_hold` and waits. Policy setting `ai_upgrade_policy` `{enabled, daily_cap}`
  (default on, 20 self-approved per rolling 24 h), read/changed by `set_upgrade_policy` without a deploy; a cloud pass
  needs the owner's step-up to change it. Past the cap or switched off, upgrades are still filed but held for the owner.
- Session guidance (`set_waiting`, server instructions, cloud brief) points to `request_upgrade` whenever a hub wait
  would have no blocker.

## Consequences

- "Waiting for hub capability" always has a concrete, approved, prioritised request behind it; no owner touch.
- A runaway loop is bounded by the daily cap and the duplicate check; spending and destructive work still need the owner.
