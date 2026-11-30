# ADR 0147: Only critical work must use Fable, Fable runs on the iMac only; cloud nested Code Mode removed (RT-1301)

- Status: accepted (2026-11-26). Supersedes ADR 0143 (withdrawn) and the tier list of RT-1300. Extends ADR 0132.

## Context
- RT-1076 (ADR 0143) added a nested `claude` session with Code Mode to the cloud lane. It never ran in a real cloud
  session: the nested bypass session is blocked by the classifier, and the ADR listed many unverified points. It was
  off in production and only added code paths that could fail.
- RT-1300 sent standard/hard/critical work to Fable on cloud accounts that have Fable.
- Owner (2026-11-26): if Code Mode on the cloud is hard, drop it; only critical work must use Fable; Fable must run on
  the iMac.

## Decision
- **Cloud nested Code Mode is removed**: setting reader, MCP `set_cloud_code_mode`, the `code_mode` field of the
  dispatch answer, `nested_code_mode` in `lead.sh`, the `/cloud/py/` assets and the two Python modules. Cloud
  sessions work batches the classic way. Code Mode on iMac workers (RT-1074) and `code_mode_ab.py` stay.
- **Only critical work must use Fable.** `route.fable_tiers` accepts `critical` only and defaults to it when empty,
  unreadable or expired. `{"tiers":[],"until":…}` (MCP `set_fable_routing off=true`) turns it off until then.
- **Fable runs on the iMac only.** Cloud routes (`routesOf`, `routeAndRecord`) are computed without Fable and stop at
  Opus. While the iMac is online, `syncFableWork` (`src/services/fableImac.ts`, part of `syncImacPreference`) marks
  open work whose route must use Fable as `requires_imac = 1, imac_pref = 5`, for projects the iMac has checked out.
  The request summary carries `fable_route`; `rt_watcher.py` starts such work on `RT_WORKER_FABLE_MODEL`
  (default `claude-fable-5-2`, effort high) and never starts anything else on Fable.
- The mark comes off (with an event) when the iMac signs off or goes silent, when the route no longer needs Fable, or
  when the iMac lacks the project; the cloud then works it on Opus. A mark the owner took off by hand
  (`imac_pref = 2`) is never put back. `releaseNonPhysicalMarks` leaves `imac_pref = 5` alone.

## Consequences
- A cloud account enabled only for Fable gets no cloud work; give it Opus/Sonnet or leave it idle.
- With the iMac off, critical work is not held: it runs in the cloud on Opus (availability over model choice).
- `imac_pref` values: 0 none, 1 old preference, 2 owner took it off, 3 physical content, 4 owner-waits access, 5 Fable.
