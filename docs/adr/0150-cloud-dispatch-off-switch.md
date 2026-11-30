# ADR 0150: A runtime switch turns cloud dispatch off; the iMac watcher works every request (RT-1312)

- Status: accepted (2026-11-26). Suspends, while the switch is on, the cloud-first routing of ADR 0045 (standby cloud
  routine) and RT-0281 (cloud-first claims). The cloud code stays in place so it can be turned back on.

## Context
- Owner decision (2026-11-26): cloud sessions stop working RT requests for now; the iMac watcher works everything.
- Until now the hub routed ordinary work of a GitHub project to the cloud first: `cloudFirst` refused a machine's
  claim, the standby round and events woke routines, and a watcher in `RT_WATCH_IMAC_ONLY` mode skipped such work.
  Removing that code would lose a working lane that we expect to want back.

## Decision
- **One runtime setting** `cloud_dispatch_off` (no migration, `settings` is key-value): JSON
  `{"off": true, "until": "<ISO or empty>", "reason": "..."}`. Empty, unreadable (logged
  `cloud_dispatch_off_unreadable`), `off` not true or `until` in the past all mean cloud on, the previous
  behaviour. An empty `until` keeps the switch on until it is cleared.
- **While off** (`src/services/cloudOff.ts`):
  - `cloudFirst` returns '' so any machine may claim any request; `requires_imac` keeps its meaning.
  - `fireRound` (standby round, which also covers the measure probe) returns `off`, and the round's skips are labelled `cloud_off`.
  - `wakeOneTraced` (event wakes) returns `off`.
  - The roadmap routine is not fired.
  - `account_canary start` is refused with a clear error.
  - A cloud session that asks `/mcp/dispatch` gets a gated idle (`idle_minutes` 0), so it ends after its current batch.
  - Every skipped wake writes the structured log `cloud_dispatch_off_skip` with `where`.
- **Watcher**: the `watcher_checkin` reply carries `cloud_off`; `fleet.py` keeps it. While it is true, the
  `RT_WATCH_IMAC_ONLY` skip (`fleet.cloud_takes`) and the 10-minute `left_to_cloud` recheck do not apply. Room,
  quota and the weekly reserve (`capacity.admit`) are unchanged, and a request a cloud session still holds
  (`held_elsewhere`) is not taken.
- **Tool** `set_cloud_dispatch` (owner or `agent:imac`): `off` (boolean), `hours` (optional, up to 2160), `reason`
  (required to turn off). Each change logs `cloud_dispatch_off_changed`. `runtime_status.cloud_dispatch` shows one
  line.
- Texts that told people "the cloud takes it now" (lease release, `releaseNonPhysicalMarks`) say the machine takes it
  instead while off.

## Turning the cloud back on
- `set_cloud_dispatch off=false` clears the setting, and the next standby round, event or claim is cloud-first again.
- Alternatively, turn it off with `hours` so the switch expires by itself.
- Cloud routines, kits and tokens are untouched, so nothing else needs to be set up again.

## Consequences
- Throughput is bounded by the iMac: about 5 concurrent sessions. The weekly reserve in `capacity.admit` defers normal-priority work when the week runs short; urgent and
  `requires_imac` work keep their own rules.
- A cloud session already running finishes its batch and then ends on the gated idle. Leases it holds are honoured until
  they expire.
- If the iMac is off, nothing works the queue; the existing watcher-silent alert (`checkWatcher`) is the signal. Its
  static playbook line (`ownerAlerts.ts` `hub_watcher`) still says the hub moved the work to the cloud; it was left as
  is (not cheap to make conditional).
