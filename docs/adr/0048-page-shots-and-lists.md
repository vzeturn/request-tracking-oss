# ADR 0048 — Page shots and request lists for the inspection console

Date: 2026-11-20 · Status: accepted (RT-0284, for RT-0272)

## Context

The AI acceptance check of RT-0272 (no type picker, a customer field for SaaS projects, a customer filter on the list)
was blocked: the inspection console (ADR 0037) could shoot only one request's page, its pictures do not reach the model
(the MCP connector passes tool results to the model as text), and nothing listed requests by customer.

## Decision

- `page_screenshot {id, role, page, project?, tenant?, kpi?, viewport?}` (`src/mcp/inspectPages.ts`,
  `src/services/pageShot.ts`): pages `form` (`/new?project=`), `list` (`/?project=&tenant=&kpi=`) and `request`
  (`/r/:id`). Besides the PNG it returns a DOM readout (headings, drop-downs with chosen value and options, buttons and
  which are on, request rows, hints and errors, visible text clipped to 6000 characters).
- The capture session is the same short, read-only test-account session as the role shots, scoped to request `id` and
  to the organisation of the chosen project. A page-shot session carries `sessions.scope_pages = 1` (migration 0046)
  and may additionally GET `/api/requests` and `/api/projects/:id/tenants`; role and voice shots keep 0 and their
  narrower guard. Writes stay refused.
- `list_requests {project?, tenant?, status?, limit?}` and `list_projects {}` read the hub's own tables. Every call is
  logged to `inspect_reads` (request 0 when no request is named).
- The web form and list accept those query parameters as initial values.

## Consequences

A page-shot session can see the request list of the scoped organisation (all of them for the owner role) for at most
three minutes, inside the hub's own headless browser; the token never leaves the Worker. The project's ops policy must
list the three tools as read tools before the acceptance check may call them.
