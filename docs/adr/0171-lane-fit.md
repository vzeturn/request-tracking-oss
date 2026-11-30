# 0171. Lane fit: route to a lane that finishes 100%

Date: 2026-11-29 · Status: accepted (owner, 29/11: each request is analysed and routed to an executor whose capability
covers it 100%, so one run finishes it without handing back)

## Context
On 29/11 the model router (ADR 0164) read RT-1600 (cash paid-in/out per shift) and RT-1608 (cash transfer between
drawers, opening float, Z report) as `feature`, risky 0, no risk hits, although its own reason said "chạm tiền". The hub
code lane (ADR 0165) takes non-risky features, so it took both and handed them back ("liên quan tiền", "cần migration").
RT-1562 (5 slices, about 9 h) was handed back as too big. The risk terms knew no POS, hotel or spa money words, the
description was scanned only when the pre-review called the work hard, and the Haiku reading had no size.

## Decision
1. Risk terms (services/modelRouter.ts) gain the money words of the POS, hotel and spa domains (cash, drawers, float,
   shifts, tips, surcharges, invoices, vouchers, Z reports, pre-auth, thu chi, két, quỹ đầu ca, đóng/giao ca, hoá đơn,
   phụ thu) and schema words (new table/column, add column, ALTER, bảng mới, cột mới). Generic words stay out: "ca" alone,
   "tip" inside a word, "tất cả làm", "có thể tiến", "chậm tiến độ", a UI drawer and a CSS float never hit. The first
   4000 characters of the description are always scanned.
2. Consistency guard: the router's own reason is scanned with the same terms. A money hit makes a plain class
   (docs_config, ui, bugfix, feature) `money`, a migration hit `data_migration`; either one makes the work risky (hit
   `reason:<label>`). A stronger class (auth, infra, investigation) keeps its class.
3. The router answer gains `est_hours` and `slices`, and the reading runs on the strong tier (Sonnet): cost stays small.
4. services/laneFit.ts holds the capability contract (`LANE_CONTRACT`) and `laneOf`:
   - `hub_code`: docs_config, ui, bugfix, feature; not risky; confidence >= 0.7 (0.6 since ADR 0173); at most 2 h.
   - `hub_code_risky`: money, data_migration, integration; risky allowed; confidence >= 0.7 (0.55 since ADR 0173, as for `hub_plan`; setting `lane_fit`); at most 2 h. A plain class
     whose only risk hits are money or schema is routed as money or data_migration.
   - `hub_plan`: either of those above 2 h; slices = max(router slices, ceil(hours / 2)), each at most 2 h.
   - `session`: everything else: security_auth, infra_ops, investigation, low confidence, no estimate, the iMac or a
     device, deletion, production operations, a critical tier, a severe incident, a compliance violation, or sign-in
     hits outside an integration (ADR 0173: or a bare sign-in word in money work).
   The lane, hours and slices are stored in `model_router_triage` (migration 0149, additive).
5. Routing-miss feedback: `recordRoutingMiss(env, requestId, lane, reason)` keeps the miss in `route_misses` (with the
   reading it replaced) and drops the reading, so the next router run reads the request again with the miss reason in
   the prompt and the missed lane excluded (a missed lane falls to `session`; ADR 0173: only while the lane's
   capability version is unchanged, and `max_misses` misses end in a session). The state CHECK of
   `model_router_triage` (ok, failed) cannot change in SQLite without rebuilding the table, so a miss is a dropped row
   plus history, not a new state.

## Consequences
Money and schema work stops reaching the plain hub code lane; work above 2 h goes to a slice plan or a session instead
of being handed back. The hub lanes read the stored lane once the main session wires them (the hub code files are out
of this slice). The router tier change moves the golden eval baseline: refresh `eval/golden-pass.json` before deploy.
More false positives on the risk floor only raise the floor (a stronger model, a session), never lower it.
