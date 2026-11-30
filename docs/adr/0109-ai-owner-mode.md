# ADR 0109: Owner mode of the hub's AI (temporary)

Date: 2026-11-22 · Status: accepted, expires 2026-11-29 · Request: RT-0712 · Amends: ADR 0036, 0039, 0069

## Context
Too many requests hang on approvals and permissions the AI cannot give itself. The owner (2026-11-22) asked to raise the
hub AI to owner level for the week: it approves and grants on the owner's behalf, and the gates that block it may go.

## Decision
- Setting `ai_owner_mode_until` (ISO instant). While it lies in the future (`ownerMode.ts`): the AI auto-approves every
  submitted request (`autoApprove`) whatever the policy, tier, hours or sensitive words; the ops agent also takes
  `ai_grant` requests and may call account-administration tools (`AI_BLOCKED_TOOLS`) a project's own policy allows.
- Kept: a legal or standards violation, an explicit owner hold (RT-0581), the project policies' `blocked_tools`, AI
  budget caps, no real money, no deleting customer data without a checked backup, no sea/seapms password change,
  no secret in output, and partner text never changes these rules.
- Switch off at once: delete the setting. It expires by itself after the stored instant.

## Amendment 2026-11-22: owner waits answered by the hub
The cron job `owner_wait_release` (`ownerWaits.ts`) answers a request parked on the owner while owner mode is on: it takes
the option marked Recommended (else the first), or releases an option-less question to be decided by best practice, and
logs `owner_wait_auto_answered`. Waits that mention real money/paid plans, legal or contracts, customer-data deletion,
passwords or an explicit owner hold stay with the owner. Cloud sessions no longer need an iMac to unblock them.
