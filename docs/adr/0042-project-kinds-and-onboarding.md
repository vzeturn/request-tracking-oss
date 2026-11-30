# ADR 0042 — Project kinds and step-by-step customer onboarding (RT-0244)

Status: accepted, 2026-11-19 (owner request RT-0244)

## Context
The project library (ADR 0039) shows every project the same way: overview, platform accounts, customers (tenants).
The owner wants two kinds of project treated differently:
- **SaaS** — one platform, many customers. Creating a customer must be guided step by step, the number and content of
  steps depend on the project, and it is only "done" when the customer is ready to go live.
- **Dedicated** — an app built for one customer (e.g. Harbor Hotel's membership app, Bông Spa's membership app). There
  is no customer list; the page should be about that customer and their app.

## Decision

### Project kind
`projects.kind` ∈ `saas | dedicated` (migration 0038, default `saas`), set by the owner in Admin or `save_project`.
Harbor Membership and Spa Membership start as `dedicated`.

- **saas**: tabs Tổng quan · Tài khoản nền tảng · Khách hàng. The customer tab gains "Tạo khách hàng" and the list of
  onboardings in progress.
- **dedicated**: no customer tab. Overview leads with the owning customer (`customer_name` from the project, else the
  organisation), the app's status, version, console, and its deployments. The account tab is "Tài khoản quản trị".

`library_overview` may add `customer_name` and `deployments:[{name, url, environment, version, status, updated_at}]`
(optional; SaaS projects ignore them).

### Onboarding contract (`library_onboarding_*` tools on the project's ops MCP)
| Tool | Kind | Input | Output |
|---|---|---|---|
| `library_onboarding_schema` | read | `{}` | `{steps:[{id, title, description?, fields:[{id, label, type, required?, options?:[{value,label}], hint?, max?}]}]}` |
| `library_onboarding_state` | read | `{onboarding_id?}` | without id: `{onboardings:[{onboarding_id, name, current_step, updated_at, ready}]}`; with id: the state below |
| `library_onboarding_step` | write | `{op:"save"\|"finish"\|"cancel", onboarding_id?, step_id?, values?, actor, reason}` | the state, or `{ok:false, code, message?, field_errors?:{field:msg}}` |

State: `{ok:true, onboarding_id, tenant_id?, name, current_step, completed_steps:[...], values:{...}, readiness:[{id, label, ok, detail?}], ready, temp_password?, admin_login?, console_url?}`.

- Field `type` ∈ `text | email | phone | url | number | date | select | textarea | checkbox | secret`.
- `save` without `onboarding_id` starts a new onboarding; the project keeps the draft so the wizard resumes later.
- The project validates every step and answers `INVALID` with `field_errors`; the hub shows them next to the fields.
- `finish` succeeds only when every readiness check passes (tenant created, host/domain, admin account, licences,
  agent install link, whatever the project needs). It may return a temporary admin password, shown once.
- `values` returned by the project never include secrets; the hub also drops `secret` fields and secret-looking keys.

### Hub rules
- Only the owner or an admin of the project's organisation reads or writes onboardings (drafts hold customer data).
- Starting and finishing need a fresh step-up (ADR 0039); saving a step and cancelling do not, so a long wizard is not
  interrupted every five minutes. Every write is audited in `library_actions` (scope `tenant`, action
  `onboarding_save|onboarding_finish|onboarding_cancel`, tenant id = onboarding id) before the call.
- Rate limit: 60 onboarding writes per user per hour, separate from the 20 account actions.
- The hub stores no field values: the audit row holds the step id only. Discord gets one line on start, finish and
  cancel, without values. A temporary password is never stored or logged.
- A project without the tools shows "Dự án chưa hỗ trợ tạo khách hàng theo bước" instead of a broken button.

## Consequences
Each SaaS project implements the three tools (follow-up requests per project). Until then the button is hidden.
Compliance: Luật 91/2025/QH15 and Nghị định 356/2025/NĐ-CP (minimal data, no copy kept by the hub), OWASP ASVS 5.0
(step-up, audit), WCAG 2.2 AA (one question group per page, errors next to fields, keyboard stepper).
