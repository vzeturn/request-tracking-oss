# Discord bot setup (decision cards only)

Since ADR 0116 (owner 2026-11-23) Discord carries one thing: **owner decision cards** (RT-0864, ADR 0115) and their
re-pings. Request cards, threads, the forum, the board, the morning digest, project channels, account linking, the `/rt`
command and the alarm posts are gone. Everything else reaches people by e-mail and Web Push, or as structured
`owner_notice` log lines.

The bot uses HTTP interactions only (no gateway, no always-on process), so it costs nothing to run. Only the Discord
user ids in `DISCORD_OWNER_IDS` may answer a card.

## Secrets

| Secret | Purpose |
|---|---|
| `DISCORD_BOT_TOKEN` | posts and edits the cards |
| `DISCORD_OWNER_CHANNEL_ID` | the channel the cards go to (preferred) |
| `DISCORD_CHANNEL_ID` | fallback channel when `DISCORD_OWNER_CHANNEL_ID` is not set |
| `DISCORD_OWNER_IDS` | comma-separated owner user ids: mentioned on urgent/high cards, the only ones who may answer |
| `DISCORD_PUBLIC_KEY` | verifies every interaction (Ed25519); without it every press is refused |
| `DISCORD_DECISIONS` | `off` stops the cards and re-pings; anything else (or unset) leaves them on |

Cards post whenever the bot token and a channel are set. There is no other Discord switch.

## Owner steps (about five minutes)

1. Open <https://discord.com/developers/applications> → **New Application** → name it `Request Tracking`.
2. **General Information**: copy **Application ID** and **Public Key**.
   Leave *Interactions Endpoint URL* empty; the setup script fills it in.
3. **Installation**: set *Install Link* to **None**. Then **Bot**: switch **Public Bot** off, press
   **Reset Token** and copy the token (shown once). No privileged gateway intents are needed.
4. In Discord, create (or pick) a server and a private channel for decisions.
5. Invite the bot — replace `APP_ID` and open the link, pick the server:
   `https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot&permissions=84992`
   (View Channel, Send Messages, Embed Links, Read Message History). If the channel is private, add the bot to it:
   channel → Edit → Permissions → Add members or roles.
6. **User Settings → Advanced → Developer Mode** on. Right-click → **Copy ID** on the channel and on your own name.
7. Put `DISCORD_APP_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID` and `DISCORD_OWNER_IDS` in
   `deploy/secrets/discord.env` (gitignored) and run `scripts/discord-setup.sh`. Set `DISCORD_OWNER_CHANNEL_ID` with
   `wrangler secret put` when the cards should go to a channel other than `DISCORD_CHANNEL_ID`.

## What the script does

Checks the token, stores `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID` and `DISCORD_OWNER_IDS` as
Worker secrets, sets the interactions endpoint to `https://rt.hubsite.example/discord/interactions` and posts a hello
message. Safe to re-run.

## Using it

- A card shows the question, a short analysis and 2–4 options (recommended first, "(Đề xuất)"), as buttons or a
  multi-select, plus **Khác…** for a free answer. The answer comments on the request, requeues it and files any grant;
  the card collapses to "✓ Đã chọn: …".
- Normal-priority cards are posted with Discord's silent flag (`SUPPRESS_NOTIFICATIONS`), so they do not buzz.
- Urgent waits mention the owner and re-ping every 15 min (at most 4 times); high waits re-ping once after 1 h; normal
  waits get the card only.
- Any other interaction (an old request-card button, the retired `/rt` command) gets a short private reply pointing to
  the web.
- To stop the cards: `wrangler secret put DISCORD_DECISIONS` with `off`.

## Leftovers

The old `/rt` command may still be registered on the server; delete it in the developer portal or ignore it (it only
returns the private reply above).
