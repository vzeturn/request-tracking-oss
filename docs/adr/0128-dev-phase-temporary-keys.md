# ADR 0128: Development phase: cloud and hub AI create temporary keys themselves (RT-1065)

- Status: accepted (2026-11-24). Relaxes ADR 0078 and ADR 0121 for a bounded time; both stay the rule once it ends.

## Context
While the products are still being built, a missing key that no source holds sent the request to the iMac (ADR 0121),
and a cloud session that needed an admin token from another project's kit, or wanted to write its own kit, waited for
the owner's step-up tap (ADR 0078). Owner mode (ADR 0109) lifts the tap only until 29/11. The owner asked that, during
development, the cloud and hub AI do this work themselves and that the rules be tightened again once the products are
complete and fully stable for customers.

## Decision
- Dispatch tuning gains `dev_phase_until` (ISO instant, '' = off; set with `set_dispatch_tuning`, no deploy). While it
  lies in the future (`isDevPhase`):
  - a need no source has (`resolveCapabilityNeed` unavailable, first time) stays with the cloud: no `requires_imac`;
    the scheduled note tells the session to create a short-lived key with the admin tokens it already has;
  - `cloud_secrets` and `get_cloud_kit pull` may name another project; the read is logged on that project's kit log
    (`cloud_read`, actor `agent:cloud:RT-xxxx dev-phase cross from <own project>`) and as `cloud_kit_cross_project_dev`;
  - cloud step-ups (`set_cloud_kit`, `request_capability`, policy and handover writes) run at once, as in owner mode.
- Expiry or clearing the field brings back the strict behaviour: requires_imac, refusal plus `kit_cross_project`
  anomaly, and the owner's tap.

## Consequences
- More keys are made by sessions with no machine-bound guard; the kit log keeps every cross-project read, and temporary
  keys are marked as such so they can be revoked when the phase ends.
- Set on prod until 2027-02-28. Tightening = `set_dispatch_tuning {"dev_phase_until": null}`.
