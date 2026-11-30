# ADR 0014 — Projects belong to an organisation; Acme sees and pays only for its own

Date: 2026-11-18 · Status: accepted

## Context
Request Tracking started with Acme's projects only. The owner (SR) also wants its own projects tracked here
(Request Tracking itself, SR Cost Calculator, sitebackup, StorePos, Channel Link sync, shared libraries, …) so the AI works
every request the same way. Acme must not see those projects, their requests or their files, and their work must never
reach Acme's monthly bill.

## Decision
- `projects.org` decides ownership: `acme` for the partner's projects, `sr` for the owner's own (migration 0017).
- The actor carries its organisation (`users.org`). `scopedOrg(ctx)` returns null for the owner and the agent (see all)
  and the person's organisation for partners and viewers (a missing organisation sees nothing).
- Scoped: request list and detail (`loadRow`, so every action, comment, task and file goes through it), the project list,
  new requests (`requireProject`), and opening an attachment by id.
- Costs and invoices count only `BILLED_ORG = 'acme'` work logs; the statement from SR Cost Calculator already covers
  Acme projects only. SR work is logged like any other request but billed to nobody.
- E-mail already goes only to partner accounts of the request's project organisation.

## Consequences
Adding a new SR project needs only `org = 'sr'` (admin page or `save_project`). A second partner organisation would need
its own billed-org decision; costs are deliberately single-tenant for now.
