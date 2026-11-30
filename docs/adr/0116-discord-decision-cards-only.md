# 0116 — Discord carries only owner decision cards

Status: accepted (owner decision, 2026-11-23)

## Context

Discord grew many jobs: a card per request with buttons, a thread per request, a forum layout, a board message, a
morning digest and per-project digests, owner reply relay, account linking with roles, per-organisation and per-project
channels, a `/rt` slash command, a picture door for cards, and owner alarms from the cron. Since the 2026-11-23 silence
(`DISCORD_NOTIFY`) none of it posted, except the RT-0864 decision cards (ADR 0115). The owner decided Discord is used
only for those decision cards and their re-pings, and the rest is removed from the code.

## Decision

1. **Kept:** `src/discord/api.ts` (`discord()`, `decisionCardsEnabled`, the `SUPPRESS_NOTIFICATIONS` message flag, signature check),
   `decisionCard.ts`, `decisionPost.ts`, `decisionInteraction.ts`, and `interactions.ts` (signature, PING, decision
   presses; anything else gets a short ephemeral reply). The `/discord/interactions` route and the DecisionCardPort /
   owner pinger wiring stay.
2. **Removed:** request cards, threads, forum, board, reply relay, link/roles, channels (with the MCP tool
   `discord_channels`), layout, project digests, the morning digest, the device enrol card, the Discord file helpers,
   the AI card brief (`src/ai/brief.ts`, job kind `brief`), their cron jobs (`digest`, `project_digests`,
   `owner_replies`, `thread_sweep`, `card_relocate`, `card_restyle`, `discord_roles`, `board`), the Discord fields in
   the admin page and `/api/me` (`discord_enabled`), the env `DISCORD_NOTIFY`, `DISCORD_GUILD_ID`, `BRIEF_MODEL`,
   `BRIEF_OFF`, and `scripts/discord-register.mjs`.
3. **Owner notices from the cron** (watcher alarms, SLO burn, health, fleet) go through the neutral `Send` port, now
   implemented by `logNotice` in `ops.ts`: one structured line `{event: 'owner_notice', call, text}`. Goal stops and
   the weekly report go by e-mail only. Library onboarding/actions and access-session revokes log a structured line.
4. **The signed picture door `/f`** stays: old messages and upload links still point at it.
5. **No destructive migration.** The columns and tables below stay in D1, unused, for a later cleanup migration (after
   a verified backup):
   - tables `discord_links`, `discord_link_codes`;
   - `orgs.discord_role_id`, `orgs.discord_channel_id`, `projects.discord_channel_id`;
   - `requests.discord_message_id`, `discord_thread_id`, `discord_card_channel`, `discord_tag`,
     `discord_thread_state`, `discord_read_id`;
   - settings keys `digest_sent_on`, `project_digest_sent_on` (and any other `discord_*` / board settings rows).
   `decision_asks.discord_channel_id` / `discord_message_id` are in use and stay.

## Consequences

- Less code and no dormant posting paths; `src/services` no longer imports `src/discord` (the ESLint allowlist is
  gone).
- **Owner alarms are now only logs.** Until a log-based alert (Workers Logs / Logpush) or a push notice is wired to
  `owner_notice` with `call: true`, the owner learns of watcher stops or SLO burn from the web pages and e-mail, not a
  ping. This is a deliberate gap to close in a follow-up.
- `UsageKind 'brief'` stays as a label so old `ai_usage` rows still read.
