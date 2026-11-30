# ADR 0016 — Organisations are data; every surface is scoped to them

Date: 2026-11-18 · Status: accepted · Extends ADR 0014

## Context
Request Tracking is the owner's (SR) tracker for every project they run, not an Acme-only tool. Acme is one partner
organisation among others to come. ADR 0014 scoped requests and projects by `projects.org`, but an audit found the rest
of the product still assumed one partner:
- costs, cost statements and invoices answered any signed-in role, whatever their organisation;
- every request was mirrored into the one Discord channel Acme reads, SR's own requests included, and so was the
  daily digest;
- organisation ids were free text (a typo created an organisation nobody could see), and the UI, e-mails, labels and
  MCP instructions said "Acme" where they meant "the requesting side".

## Decision
- `orgs` table (migration 0018): id, name, `discord_channel_id`. Seeded with `acme` (channel `default` = the
  `DISCORD_CHANNEL_ID` secret) and `sr` (no channel). Only the owner adds or renames organisations
  (`/admin/orgs`, MCP `list_orgs`); projects and people must name an existing organisation (`requireOrg`).
- Visibility: the owner and the agent see every organisation; a partner or viewer sees only their own — organisations,
  projects, requests (an `org` filter can narrow but never widen), files, and the Discord channel id is owner-only.
- Billing: costs and invoices are open to the team and to `BILLED_ORG` only (`canSeeBilling`); everyone else gets 403
  and the web hides the "Chi phí" page.
- Discord: a request is mirrored to its organisation's channel; no channel means no mirror. The digest and owner
  alerts go to `DISCORD_OWNER_CHANNEL_ID` when set (whole picture); otherwise to the shared channel and then cover only
  organisations mirrored there.
- Wording is neutral: "bên yêu cầu" in labels, progress, digest and e-mails; the header shows the person's organisation
  (or "Tất cả dự án" for the team); staff get an organisation filter and the organisation name on each row.

## Consequences
A new partner is: add an organisation (optionally its own Discord channel), add its projects and people. Its requests
stay invisible to Acme and vice versa. Billing stays single-tenant (`BILLED_ORG`) until a second paying partner needs
its own statement — that will need its own decision. SR requests are not on Discord until the owner gives `sr` a channel
or sets `DISCORD_OWNER_CHANNEL_ID`.
