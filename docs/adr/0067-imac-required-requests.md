# ADR 0067: A missing permission becomes a request the iMac must handle; the stuck request resumes by itself

Date: 2026-11-21 · Status: accepted · Request: RT-0427

## Context
The hub's ops agent and the cloud sessions regularly stop on a missing permission: a role or account, a repo or console
grant, a cloud permission, or a step only the physical iMac can do. Keys and key files already have their own path
(ADR 0057, `request_capability`). For everything else they parked the request on the owner or as "[cần iMac]",
and the gap reports of the ops agent and the acceptance check (ADR 0036) waited for approval and only covered high and
urgent requests. The owner gave the iMac full authority (RT-0416). The owner wants these gaps to become requests the
iMac handles, and wants the blocked work to start again by itself once they are done.

## Decision
- New column `requests.requires_imac` (migration 0070), shown as "Bắt buộc iMac xử lý". While it is set:
  - the cloud dispatcher skips the request (`candidates`) and `cloudFirst` never holds it for the cloud;
  - the hub's ops agent skips it (`ELIGIBLE`);
  - `claim_work` refuses it to every machine except `imac`;
  - the iMac watcher keeps it off the cloud lane, ranks it first, and its handoff states the iMac's full authority:
    approve, grant, merge and deploy, then finish the request completely per best practice.

  The owner switches the flag on the request page (`PATCH /api/requests/:id/requires-imac`). Sessions use the MCP
  tool `set_requires_imac` or `create_request` with `requires_imac`.
- New MCP tool `request_imac_access(id, missing[], why, project_id?)`, open to cloud passes too. It files a permission
  request on the project that manages the resource, through `fileProposal` with `imac: true`:
  - origin `ai_grant`, `requires_imac = 1`;
  - created already approved, by "AI (iMac toàn quyền)";
  - deduplicated against open requests with the same or a similar title.

  If the blocked request is in progress, it is parked on the hub with the permission request as `waiting_blocked_by`.
  Parking clears the claim, revokes the cloud pass and writes the note `[chờ iMac cấp quyền] RT-xxxx …`.
- The trigger is the existing blocker resume (`resumeHubWaits`): when the permission request is delivered, accepted,
  rejected or cancelled, the blocked request becomes due again and a session continues it.
- Gaps found by the ops agent and the acceptance check (`raiseGap`) now take the same path. They are filed for every
  priority, not only high and urgent. They are approved at once and marked for the iMac.
- The briefs say when to use it: the cloud brief, the batch brief and the MCP server instructions. A missing key or
  key file still goes to `request_capability`; a missing permission goes to `request_imac_access`. Neither case is a
  question for the owner.

## Consequences
- Permission gaps no longer wait for the owner or depend on a session remembering to come back.
- The iMac becomes the single place where access is granted. It must stay on: if it is off, the requests that need it
  show as overdue (`reportOverdue`) instead of silently going to the cloud.
- The kept guards still apply to the iMac (RT-0416):
  - no new spending, legal acts or irreversible customer-data steps without the owner;
  - no secrets printed or committed;
  - no account administration by the hub ops agent.
