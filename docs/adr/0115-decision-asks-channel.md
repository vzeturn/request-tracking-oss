# 0115 — Decision asks: one card on the hub channel for every permission ask

> **Superseded in part (RT-0888, 2026-11-23).** The Discord request cards, the daily digest and the `/rt` slash command
> named below are gone: ADR 0116 (RT-0864) keeps only decision cards on the `rt-quyết-định` channel, and ADR 0117
> (RT-0866) moves every other owner notice to in-app toasts + phone push (`docs/OWNER_ALERTS.md`). A "normal" owner ask
> is now an `owner_action` toast, not a digest line. The decision-card flow below still holds.

Status: accepted (RT-0864, 2026-11-23)

## Context

Cloud sessions ask for permissions in three ways: `request_imac_access`, `request_capability`, and `set_waiting` with
`waiting_on owner` about an access. Until now each one became a plain owner wait with up to four bare string options on the
request card. The owner had no analysis (what is needed, why, what happens if refused) and no risk reading. The owner had to
answer many asks the hub may settle alone (owner authority grant, RT-0416/RT-0712).

## Decision

1. **Typed model.** Every permission ask becomes a `DecisionAsk` (`src/services/decisionAsk.ts`). It has a question, a short
   header, 2–4 options and an analysis. Each option has a label, a description, a risk (low/medium/high, shown as 🟢 Thấp /
   🟡 Vừa / 🔴 Cao) and an optional `value` (`grant_org` / `grant_project` / `refuse`). At most one option is recommended, and
   it is shown first with "(Đề xuất)". The analysis covers need, why and impact if refused. The model is validated. The
   `set_waiting` MCP schema takes option objects or plain strings: a plain string is a medium-risk option and the first one is
   recommended, so old callers keep working. An access ask with no options gets the defaults "Cấp cho cả tổ chức" (Đề xuất) /
   "Chỉ dự án X" / "Không cấp".
2. **Tiering** (`tierOf`).
   - The owner keeps the categories the global rules keep, matched by the policy that already guards hub answers
     (`KEPT` in `ownerWaits.ts` plus a few extra phrasings): new money, legal acts in the owner's name, irreversible customer
     data, sea/seapms passwords, printing or committing secrets. The owner also keeps everything while autonomy is paused
     (`autonomyPause`), and any ask whose recommended option claims a person already did something.
   - Every other ask is in the hub's autonomy. The hub takes the recommended option at once and applies it, filing the grant
     or answering the session. Its card is posted already collapsed: "✦ AI hub đã tự quyết · AI hub tự chọn: X vì …".
3. **Storage.** Tables `decision_asks` and `owner_pings` (migration 0107). It has one row per ask, holding the JSON ask, the context needed to
   apply a grant, the tier and its reason, the status (open/answered/closed), the answer and who answered, and the Discord
   message id. A newer ask closes the older open one of the same request.
4. **Discord card** (`src/discord/decisionCard.ts`, pure and snapshot-tested).
   - Layout: one embed with accent 0x7C5CFF, the title "◆ Cần quyết định · header", the question and one line per option,
     three inline fields (Cần gì · Vì sao · Nếu không cấp), and the footer "RT-xxxx · trả lời một chạm".
   - Controls: one button per option, with the recommended one primary. A multi-select ask uses a string select with
     `max_values` > 1 instead. "Khác…" opens a modal for free text, and "Mở web" links to the request.
   - Placement: cards go to `DISCORD_OWNER_CHANNEL_ID`, falling back to the main channel, and never to a partner channel.
   - Notification: an owner ask mentions the owners and pushes their phones; a hub decision is silent.
   - Custom ids are `dq:<ask>:o:<i>`, `dq:<ask>:s`, `dq:<ask>:x` and `dqm:<ask>`.
5. **Answering** (`decisionAnswer.ts`, `decisionInteraction.ts`).
   - Only the owner answers. A press goes through the existing signature check and account link.
   - The answer takes the same path as a reply on the request: a comment, and the owner wait becomes a due `scheduled` wait,
     so dispatch picks the request up again at once.
   - A grant option files the grant request and parks the stuck request on it. Its delivery resumes the request through
     `resumeHubWaits`.
   - The same message is edited to "✓ Đã chọn: X" with the buttons removed (interaction response type 7); no new message is
     posted.
   - A card whose question was answered elsewhere collapses as "✓ Đã xử lý" on the next press.
   - The request card no longer shows a second set of answer buttons while a decision card is open.
6. **Owner escalation** (owner addendum: urgent work that waits too long dies; `ownerEscalation.ts`).
   - Urgency comes from the request: priority `urgent` or severity critical/blocker is urgent, priority `high` is high, and
     everything else is normal.
   - An urgent or high owner ask mentions the owners on its card and pushes their phones. A normal one is posted silently,
     and the daily digest carries it.
   - The cron (`owner_repings`, no AI call, not pausable) re-pings every request that waits on the owner, decision ask or
     plain wait. Urgent work is re-pinged every 15 minutes, at most 4 times; high work once after 1 hour.
   - A re-ping is a short reply under the decision card when there is one, plus a phone push.
   - Rounds are counted once per wait episode in `owner_pings`, keyed by the 'waiting' event that started the wait. A round
     is claimed before it is sent, so overlapping crons never double it. Re-pings stop as soon as the request no longer
     waits on the owner.
7. **Layering.** Services post through a `DecisionCardPort`. The Discord adapter (`src/discord/decisionPost.ts`) is plugged in
   by the composition root (`src/index.ts`), as is the re-ping sender (`useOwnerPinger`), so `src/services` imports no
   Discord code (RT-0367 lint).

## Consequences

- The owner answers fewer asks, and each one comes with analysis and risk on one card.
- An answer given on the web (rather than on the card) clears the wait, but it neither collapses the card until it is pressed
  nor files a grant from the decision; the session asks again on its next run if it still needs the grant.
- Rejected: posting a new message per answer (noise); putting the decision in the partner's request thread (leaks the
  internal analysis).

## Gate
Decision cards and owner re-pings use `decisionCardsEnabled` (bot token + channel, `DISCORD_DECISIONS` not "off"), not `DISCORD_NOTIFY`: the owner silenced the rest of Discord the same day but asked for these asks on Discord.
