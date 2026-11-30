# 0173. The hub code lanes take the approved work they can finish

Date: 2026-11-29 · Status: accepted (RT-1621; owner 29/11: the hub AI finishes whole requests itself, target at least
50% of approved requests). Extends ADR 0171 (lane fit) and ADR 0165 (hub code lane).

## Context
On 2026-11-29 the hub took 0 of 20 approved requests. Read-only production data showed four causes:
1. All 17 stored readings of approved requests were `lane = session`. The router's confidence on them was 0.55-0.65;
   the lane floor was 0.7 for every hub lane.
2. Ten `route_misses` rows (lane `hub_code`, 13:12:33Z) came from hand-backs made before the risky lane and the plan
   lane existed. `laneOf` excluded only the missed lane, but the picker treated any `handed_off` job of the approval
   round as final, so one `hub_code` hand-back closed every hub lane for the request until its next approval.
3. The model handed work back for reasons the hub is meant to handle: "touches money / permissions", "unverified, must
   be checked on a real store", "5 slices, about 9 h", "needs a new migration", "3 searches found nothing". An answer
   without a readable step twice in a row ("model returned end_turn") was also recorded as a hand-back.
4. A sign-in word in a title (`auth:title:dang nhap`) sent money work to a session, although the request only mentions
   the screen the feature sits behind.

## Decision
1. **Confidence floor per lane, as a setting.** Defaults: `hub_code` 0.6, `hub_code_risky` 0.55, `hub_plan` 0.55
   (`LANE_MIN_CONFIDENCE`). Setting `lane_fit` = `{"min_confidence": {...}, "max_misses": 2, "until": "<ISO>"}`
   (`services/laneTuning.ts`); each value optional, a floor outside 0.4-0.95 or a miss limit outside 1-5 falls back to
   the default, and past `until` the whole override expires.
   Why these numbers: the router's prompt defines 0.6 as "unsure, go one tier up", so readings cluster at 0.55-0.65 and
   0.7 selected almost nothing. The floor only guards against a wrong *class*; what protects the product differs by lane:
   - the risky lane runs on the top model, has the destructive-SQL guard and an independent review before merge, so a
     0.55 reading is acceptable there;
   - the plan lane cuts the work into slices of at most 2 h, each with its own tests, PR and (for risky work) review, and
     stops after two failed tries of a slice, so 0.55 as well;
   - the plain lane has tests but no reviewer, so it keeps a higher floor, 0.6.
   Below 0.55 the router itself says it cannot tell the class; those stay with a session. The risk floor is unchanged.
2. **Misses are tied to the lane's capability.** `LANE_CAPABILITY` holds a version per lane; `route_misses.capability`
   (migration 0151, default 1) records the version a miss was made at. A miss excludes its lane only while the version
   is unchanged. This change bumps all three hub lanes to 2, so the ten back-filled misses no longer count. After
   `max_misses` (default 2) misses at current capability, in any hub lane, the request goes to a session.
3. **A hand-back ends the round only until the router reads the request again for a hub lane**
   (`REROUTED_HANDOFF_SQL`). The hand-back drops the reading and records the miss; if the next reading still names a
   hub lane (another lane fits, or the capability changed), the picker takes the request again. Bounds: the miss limit
   above and `MAX_ROUND_TRIES` jobs a round.
4. **A hand-back must name what is missing.** The step schema gains `missing`. Valid reasons: source or a reference
   document that is really absent (path or name), a credential (name), or a session-only risk (which one). A hand-back
   without it is refused once with that list; a second one is always taken, so a job cannot spin. The stored reason is
   "<reason> — còn thiếu: <missing>". Not reasons, in every lane: size (choose `plan`; a `hub_plan` reading starts the
   job with a hint to plan early), a few failed searches, and items the documents mark as unverified.
5. **Unverified items are built, and the check is passed on.** The model implements the documented behaviour and lists
   what only a real store, device or person can confirm in `checks` when it finishes (at most 8 short lines). They go
   to the PR body, a request note and `hub_code_jobs.checks` (migration 0151); the hub's delivery appends them to
   `partner_check`, so the person with the store confirms after release instead of the work waiting for them.
6. **Risky lane rules.** Money, migrations and permission *checks around a business feature* are the lane's work.
   Session-only stays: changing the sign-in or permission mechanism itself, secrets, infrastructure, CI, real money
   movements, real customer data.
7. **Sign-in word hits.** An auth hit still sends work to a session, with two exceptions: class `integration` (as
   before) and class `money` when the hit is only a bare sign-in word in the title or description (log in, log out,
   sign in, "đăng nhập"). Hits from paths, or words such as password, token, OTP, RLS, permission or role, still stop.
   The picker accepts auth hits only when the stored lane is a hub lane, that is, when `laneOf` cleared them.
   Conservative on purpose: class `security_auth` never reaches a hub lane, and plain classes with an auth hit stay
   with a session (they have no reviewer).
8. **Two unreadable answers fail the job as a transient error** (retried by a later tick, at most `MAX_ROUND_TRIES`),
   instead of handing the request to a session for a fault of the model call.
9. **Hub share per day.** `get_ai_growth` → `zero_touch` gains `hub_closed`, `hub_share_pct`, `hub_share_met` per
   Vietnam day and in the total, against `HUB_SHARE_TARGET_PCT` = 50. The split by worker already existed; the share
   and the target did not.

## Not done
Reference documents that live outside the project's repository (for example a design folder of another repository)
are still unreachable for a job: reading them needs a per-project map of allowed repositories and paths, a relay read
and a size cap, more than this change. Such a job hands back naming the document, which is now the rule in point 4;
the documents a project needs should be committed to its own repository (being done for pad-order's GAPS.md).

## Consequences
- More requests reach the hub lanes, at a lower router confidence; wrong takes cost a job and one miss, then a session.
- A job may be retried after unreadable answers: up to three jobs of model spend in a round, inside `hub_code_budget`.
- Step prompts and the step schema changed, so the golden eval baseline must be refreshed before deploy.
- Stale `session` readings of approved requests are not re-read by themselves: after deploy they must be dropped once
  so the router reads them with the new floors.
- Still session-only: the iMac or a device, data deletion, production operations, a critical tier, a severe incident, a
  compliance violation, classes security_auth, infra_ops and investigation, and requests of type data.
