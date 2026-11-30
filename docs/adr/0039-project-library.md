# ADR 0039 — Project library and account administration through the hub (RT-0228)

Status: accepted, 2026-11-19 (owner decisions in RT-0228)

## Context
Partners (e.g. Acme) ask the team for console addresses, superadmin logins and resets of passwords, MFA and
passkeys, for the platform and for each tenant's admin. Every project already hands the hub an ops channel (ADR 0027:
MCP url + sealed key + tool policy). The owner wants one place, per organisation, to see and manage all of it.

Owner choices: "get the password" means **issue a new temporary password, shown once, changed at first sign-in**; the
hub never stores or re-shows a password (stored passwords are one-way hashes; OWASP ASVS V2, VN PDPL 2025). Sensitive
actions only by an **organisation admin with a fresh step-up**; other members read only. First the projects that have
an ops channel (Check-In, Spa Membership, PMS, E-Invoice, PadOrder); others show info only.

## Decision

### Contract every project's ops MCP implements (`library_*` tools)
| Tool | Kind | Input | Output |
|---|---|---|---|
| `library_overview` | read | `{}` | `{console_url, environment, version, status:"ok"\|"degraded"\|"down", tenants_count, notes?}` |
| `library_tenants` | read | `{query?, limit?≤200, cursor?}` | `{tenants:[{tenant_id, name, hosts:[...], status, plan?, created_at, agent_install_url?, agent_install_command?}], next_cursor?}` (the two agent fields since RT-0228: https link and one-line install command of the tenant's on-site agent) |
| `library_accounts` | read | `{scope:"platform"\|"tenant", tenant_id?}` | `{accounts:[{account_id, login, display_name, email?, role, active, locked, mfa_enabled, passkeys:int, last_sign_in_at?}]}` |
| `library_account_action` | write | `{scope, tenant_id?, account_id?, action, login?, display_name?, email?, role?, actor, reason}` | `{ok:true, account_id, temp_password?, must_change:true, sessions_revoked:bool}` |

`action` ∈ `create | reset_password | reset_mfa | reset_passkeys | unlock`.
- `create` and `reset_password` return `temp_password` (≥ 16 chars, random), set must-change-at-next-sign-in and
  revoke the account's sessions. `reset_mfa` / `reset_passkeys` remove the factors so the user enrols again at next
  sign-in, and revoke sessions. Never return a password hash, MFA secret or recovery code.
- `create` at scope `platform` makes a superadmin; at scope `tenant` a tenant admin.
- Each project audits the call in its own log with `actor` (hub user e-mail) and `reason`, and never logs
  `temp_password`.
- A project that cannot do an action answers `{ok:false, code:"UNSUPPORTED"}`; the hub shows it greyed out.

The tools are listed in the project's handover policy: the three reads in `read_tools`, `library_account_action` in
`write_tools`. The hub's AI ops agent must not call `library_account_action` (hub-side block list), only people.

### Hub
- Page **Thư viện dự án**: projects of the viewer's organisation (owner sees all). Per project: overview, platform
  accounts, tenants, each tenant's admin accounts, and actions. Data is fetched live through the ops channel; nothing
  but the audit is stored.
- **Organisation admin**: new `users.org_admin` flag (owner always admin). Others of the organisation read only.
- **Step-up**: a sensitive action needs a step-up done in the last 5 minutes, by passkey (WebAuthn, user verification
  required) with an e-mailed 6-digit code as fallback (10 min, 5 tries, hashed). Step-up state is bound to the session.
- Temporary password goes straight from the project to the browser once (`Cache-Control: no-store`), is never written
  to D1, logs, timeline or Discord, and is masked by `redact()` if it ever reaches text.
- Audit table `library_actions` (who, org, project, scope, tenant, account, action, reason, result, ip, at); owner sees
  all, an org admin sees their organisation's. Discord owner channel gets a one-line notice per action (no secrets).
- Rate limit: 20 sensitive actions per user per hour.

## Consequences
- One contract, five implementations: each project adds the `library_*` tools in its own session (one RT request per
  project) and re-runs handover so the hub may call them.
- Partners manage their own accounts without the team; the team keeps a full trail.
- A compromised partner admin session still needs a passkey or the mailbox for each sensitive action.
