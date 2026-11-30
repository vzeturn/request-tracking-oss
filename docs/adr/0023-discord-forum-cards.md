# ADR 0023 — Request cards in a Discord forum, tagged by status and project

Date: 2026-11-18 · Status: accepted

## Context
Each request has a card in its organisation's Discord text channel plus a thread for the conversation. With dozens of
requests the channel becomes a long scroll: nobody can see at a glance what waits, what is in progress and what waits
for acceptance, nor filter by project. The bot now has administrator rights in the server.

## Decision
- An organisation's channel (`orgs.discord_channel_id`) may be a **forum** (channel type 15). The bot detects the type
  and posts each request as one forum post: the card is the post's first message, the conversation is the post itself
  (message id = thread id). A text channel keeps the old card + thread layout.
- Each post carries two **tags**: its status group (Chờ nhận, Cần bổ sung, Đang làm, Chờ nghiệm thu, Hoàn thành,
  Đã đóng) and its project (name without the "Acme" brand, ≤ 20 characters). Tags are created on first use, moderated
  (only the bot sets them), and cached in `settings` (`discord_forum:<channel>`). A forum keeps at most 20 tags; a tag
  that does not fit is skipped and logged, the card still posts.
- `requests.discord_card_channel` records where the card lives and `discord_tag` the status tag last applied, so a
  status change retags the post with one call.
- **Moving to a new channel**: when an open request's card sits outside its organisation's current channel, its next
  update posts a fresh card there, and the old card is replaced with a link to the new one and its thread archived.
  The cron also moves up to 5 such requests per run (`card_relocate`). Closed requests stay where they are.
- Before editing a forum post the bot unarchives it (Discord archives idle posts after 24 h).

## Consequences
- Partners filter the forum by tag instead of scrolling; the owner sees open work per status at a glance.
- Switching an organisation to a forum is a data change (`orgs.discord_channel_id`), no deploy.
- Thread polling covers every channel that holds a card, old and new.
