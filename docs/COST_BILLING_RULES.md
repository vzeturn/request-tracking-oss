# Billing rules (moved from the retired SR Cost Calculator)

The SR Cost Calculator (`srcost`, chiphi.hubsite.example) is retired: the monthly cost page is a Request Tracking feature
(`src/services/costModel.ts`, `costAi.ts`, `cloudCost.ts`, page `/costs`). These are the owner's rules; the code
implements them and this file is where they are kept. Dates are when the owner decided.

## What is billed
- AI: measured tokens at API list price times a factor = max(plan share, floor 0.30) (2026-11-18, floor raised from 0.2
  on RT-0143). One project never pays more than one Ultra plan (200 USD/month). Partners see only item + unit price.
- Labour: only the owner's real involvement (review, test, decision, discussion), sized by difficulty/time/volume.
  AI-only work carries no labour; hours are never AI-estimated. Rate 500,000 đ/h; Acme promo 350,000 đ/h through
  2026-12 (RT-0173), standard again from 2027-01; SR projects stay at standard. Design work 1,000,000 đ/h (outsourced).
- Urgent work (2026-11-29, RT-1595): hours logged on an emergency request (priority urgent, or a critical/blocker bug,
  `isEmergency`) are priced at rate × 1.2 to make up for the extra effort. Runtime setting `billing_urgent_multiplier`
  (default 1.2, accepted 1–3, "1" turns it off; `src/services/urgentBilling.ts`). Applied at `log_work` time; an
  explicit `amount_vnd` is never changed and logs already recorded keep their amount.
- Hosting/infrastructure: always billed, never waived. Cloud = every Fly app of org `app-151` plus related cloud; shared
  items go to project RT HUB. A project's own cloud shows under that project.
- Third-party services (SMS/OTP/ZNS, e-mail, e-invoice gateway, R2): billed from real invoices.
- Card FX fee 3% is folded into the USD to VND rate, never a separate line. No management fee, no VAT.
- Item lines show item + quantity × unit price ("2 giờ × 350.000 đ/giờ", urgent as "×1.2 khẩn cấp") on both the owner
  cost page and the invoice (owner decision 2026-11-29, RT-1596). The AI price factor and other internal derivations
  stay hidden from partner views and the invoice (`publicBasis` strips "(×…)" from a line's basis).
- Every waived line, request and project names its rule (`waive_reason`, RT-1596): `spa_package` Thuộc gói SPA,
  `pda_regression` Lỗi bản IIS/PDA — không tính, `admin_internal` Quản trị nội bộ, `agent_upgrade` Nâng cấp agent,
  `sr_internal` Dự án nội bộ SR, `package_project` Thuộc gói phát triển, `logged_free` Ghi nhận 0 đ — không tính.
  The reason only labels; totals come from the same rules as before.
- The statement reconciles: Σ projects + cloud + services = total to pay; the cost page warns when it does not.

## Packages (AI and labour waived, hosting still billed)
- PDA Order: no development fee (inside the SPA package); work not related to SPA is charged from 2026-11-16, per request
  (`log_work` labour + ai); SPA requests stay uncharged.
- DevLibrary and Request Tracking are SR package projects: counted for checking, not billed.
- Never bill an item the owner has not approved: list it and ask first.

## Retired pieces
- `python3 -m srcost build`, launchd `vn.sr.cost-statement`, the Claude Code SessionEnd hook
  `scripts/session-publish.sh` and the chiphi.hubsite.example site. The hub replaces them with the 8-hourly `cost_rollup`
  (RT-0391), Fly measurement (`cloud_costs`) and the AI usage the iMac pushes (`ai_session_usage`).
- The last stored `cost_statements` payload still supplies rates, project list and pre-2026-11-19 AI lines to
  `costModel.ts`; nothing pushes a new one any more (the `/api/ingest/cost-statement` route was removed). Rates are constants in `costModel.ts` (`RATE_DEFAULTS`).
