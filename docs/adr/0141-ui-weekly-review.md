# ADR 0141: Weekly modern-UI review with before/after images (RT-1173)

## Context
RT-1134 reviewed the guest app screen by screen (layout, spacing, consistency) and fixed what scored worst, with before/after
captures. The owner wants that review to repeat for every project that has a user interface: PMS, PadOrder, Check-in,
Membership, SPA and E-Invoice.

## Decision
- Cron job `ui_review` (src/services/uiReview.ts) runs every 5 minutes but acts once per ISO week, on Monday Vietnam time. It
  files one approved request per UI project (`fileProposal`, same path as the quality review of RT-0885), titled
  "Rà giao diện hiện đại hằng tuần <week>".
- The request carries the three criteria (layout, spacing, consistency), the procedure (screen list, before images, one fix
  request per Critical/High finding with images, after images) and the acceptance criteria (scored report, fix requests with
  before/after images, list in the delivery). The hub calls no model and writes no code; a cloud session of the project does the work.
- Idempotent: setting `ui_review_week` moves only when no filing failed; a project whose earlier review is still open is skipped
  (duplicate title check), so slow projects never pile up reviews.
- Projects: default list in code, override with setting `ui_review_projects` (comma separated ids). Pause: `ui_review_paused` = 1
  or the autonomy pause.

## Consequences
- The first round is filed on the first Monday after deploy. To run a round sooner, the owner files the same request by hand with the text of `reviewDescription`.
- Images are attached by the reviewing session (upload_link); the hub only requires them in the acceptance criteria.
