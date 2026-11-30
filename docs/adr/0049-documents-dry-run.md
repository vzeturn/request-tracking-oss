# ADR 0049 — Documents dry run and customer map for the inspection console

Date: 2026-11-20 · Status: accepted (RT-0283, for RT-0271)

## Context

The AI acceptance check of RT-0271 (optional project and customer on /documents, stamped on the drafts and the created
requests) was blocked: it could not drive /documents, and it had no way to read a project's customer map. The owner
approved under conditions: the test account acts only as a sender, nothing real is created (no mail, Discord or
pre-review), the customer map returns only id and display name, and every use is logged.

## Decision

- `documents_screenshot {id, project?, tenant?, text?, viewport?}` (`src/mcp/inspectDocuments.ts`,
  `src/services/documentsShot.ts`) opens /documents in the hub's headless browser as the partner test account, chooses
  the project and customer, attaches one synthetic text file and presses "analyse". It returns the PNG, the customer
  picker's options, the intake calls with their status, the drafts as data and the DOM readout of ADR 0048.
- `/api/intake/analyze` stores nothing (the drafts live in the page). A page-shot capture session
  (`sessions.scope_pages = 1`) may call it; every other write, including creating requests, stays refused. Role and
  voice shot sessions keep their narrower guard. The tool never presses "create" and offers no owner role.
- `project_tenants {project, id?}` returns the project's kind, its live customer list as `{tenant_id, name}` only, the
  customers saved on its requests with counts, and the customer saved on request `id`.
- Both tools write `inspect_reads` and a structured log line.

## Consequences

Each dry run spends one analysis of AI under the usual daily limit and is visible in the cost table. The sender's
test account sees the chosen project's organisation for at most three minutes. The request-tracking project's ops policy
must list the two tools as read tools before the acceptance check may call them.
