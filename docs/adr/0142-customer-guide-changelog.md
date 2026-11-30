# ADR 0142: Weekly customer guide and changelog per project (RT-1179)

## Context
Customers need a Vietnamese user guide and a changelog that match the running version. Writing them by hand after each release does not keep up.

## Decision
- Cron job `customer_guide` (src/services/customerGuide.ts) acts once per ISO week, on Monday Vietnam time, and files one approved request per project (`fileProposal`, same path as ADR 0141), titled "Cập nhật hướng dẫn sử dụng và nhật ký thay đổi cho khách <week>".
- The cloud session of the project lists the delivered requests since the last changelog, writes customer-language entries and updates the affected guide sections, committing `docs/guide/HUONG_DAN.md` and `docs/guide/NHAT_KY.md` through a PR. The hub calls no model.
- Idempotent: setting `customer_guide_week` moves only when no filing failed; a project with an open earlier request is skipped. Projects: the six UI projects of ADR 0141, override with `customer_guide_projects`. Pause: `customer_guide_paused` = 1 or the autonomy pause.

## Consequences
- The first round is filed on the first Monday after deploy, so the "6 projects within 7 days" criterion is met when those sessions deliver. A faster start means filing the same request by hand with the text of `guideDescription`.
