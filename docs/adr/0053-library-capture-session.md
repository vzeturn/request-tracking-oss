# ADR 0053: Library page shots as a test organisation admin (RT-0228)

Date: 2026-11-20 · Status: accepted

## Context
RT-0228 (project library per organisation) must be verified by the AI session itself. The owner chose
"give the AI session a test login" over borrowing a real person's session. Capture sessions (ADR 0037)
already let `/mcp/inspect` screenshot pages as test accounts, but none of them could read `/library`:
the library is only for organisation admins, and capture sessions are confined by `guardCapture`.

## Decision
- Migration 0048 adds `ai-shot-orgadmin@test.rt.hubsite.example`, a test partner account (`test_account=1`,
  `org_admin=1`) that is never a real person.
- `page_screenshot` gains `page: "library"` with optional `project`, `tab` (`overview|platform|tenants`)
  and `org`. The shot runs as that account, scoped to the chosen organisation (`scope_org`), and the
  session is marked `scope_pages = 2` (library shot).
- `guardCapture` lets a library shot GET only the library read endpoints. Every POST (actions, step-up,
  session revoke), people edits and every other API stay refused; the session lives 3 minutes and is
  revoked right after the shot.

## Consequences
- The AI can check what an Acme admin sees (project list, console info, customers) without any secret.
- Sensitive actions (create/reset account, 2FA, passkey) are never runnable from a shot: they stay
  covered by unit tests and the `library_actions` audit, and by a person when needed.
