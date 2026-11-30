# ADR 0024 — Partners act on Discord; organisation roles; the owner's live board

Date: 2026-11-18 · Status: accepted

## Context
Discord was the owner's door only: partners had to open the web to file, answer or accept, and every member of the
server saw every organisation's channel unless the owner set permissions by hand. The owner also had to wait for the
morning digest, or open the web, to see what needs them right now.

## Decision
- **Linking**: `/rt link email:` mails a 6-digit code to an active account (same reply whether or not the account
  exists); `/rt link email: code:` links the Discord user to it. Only the code's hash is kept, 15-minute life,
  5 tries, one code a minute. `/rt unlink` removes the link. Table `discord_links`.
- A linked person acts **as their account**: role and organisation are read from `users` on every action, so a
  deactivated account stops at once. Partners may `list`, `show`, `new` (project autocompletes to their
  organisation's projects), `accept`, `reopen`, `cancel`, `comment` (never internal), and press the card buttons;
  the services still check each request belongs to their organisation. Messages a linked partner writes in a
  request's post become their comment (with files), acknowledged with ✅.
- **Organisation roles**: `orgs.discord_role_id`. Linking gives the member that role; the cron
  (`discord_roles`) takes it back when the account is deactivated or moved, gives the new one, and drops the link
  of a deactivated account. A forum restricted to the role is then visible to exactly that organisation.
- **Live board**: with `DISCORD_OWNER_CHANNEL_ID` set, one pinned message there lists counts by status and
  organisation, emergencies (and which machine holds them), what waits on the owner, live machines and the month's
  cost. The cron edits it only when its content changes; the channel is renamed `rt-owner-N-cho` while N requests
  wait on the owner (Discord allows two renames per ten minutes; a refused rename is retried next run).

## Consequences
- Partners can work entirely in Discord; the web stays the full record.
- Locking an organisation's forum to its role hides it from members who have not linked yet: the owner switches a
  forum to role-only once that organisation's people have linked.
