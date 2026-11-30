# 0144 Cross-project contract tests (RT-1171)

## Context
The hub reads every project through the library tools of its ops MCP (ADR 0039, 0042): `library_overview`, `library_tenants`, `library_accounts`, `library_account_action` and the three onboarding tools. The hub's parsers are lenient on purpose, so a project that renames a field (`tenant_id` to `id`) breaks the console silently: the page shows an empty id and nothing fails. Nothing described the contract per project or stopped a change on either side that broke the other.

## Decision
- **Contract files** `contracts/ops-library/<project>.json`: one per integration pair (hub with sea-pms, pad-order, acme-einvoice, acme-checkin, dev-library = the dl-agent admin MCP). Each lists the tools the project's ops channel must expose and one answer per read tool, as `tools/call` returns it. `source` says whether the answers are a `contract-sample` (shaped by this contract) or a `test-recording` (taken from the project's test deploy); today all five are samples, so a project session that changes its answer shape updates its file in the same PR, and replacing samples with recordings is the next step.
- **Strict validator** `src/services/projectContracts.ts` (`answerViolations`, `contractViolations`): required fields and types per tool, allowed status and field types, https console URL. It is stricter than the hub parsers on purpose. It reuses the hub's own id and key patterns, requires at least one onboarding step, and covers both forms of `library_onboarding_state` (one record, or the list when called without `onboarding_id`). The two write tools (`library_account_action`, `library_onboarding_step`) are checked by name only; their answers have no sample yet.
- **Gate** `test/projectContracts.test.ts` runs in `pnpm exec vitest run`, which `scripts/deploy.mjs` runs before every release; a failing contract stops the release. The same test checks the hub side: `LIBRARY_TOOLS` must equal the tools the contract files list, and the hub parsers (`cleanSchema`, `cleanState`) must accept each project's onboarding answers unchanged.
- **Blocked change**: tests rename `tenant_id`, drop a tool, change a type, a status and a field type, and show each is reported with the exact path.

## Consequences
- A hub change to a library tool name or parser, or a contract file edit that no longer fits the hub, fails the suite before merge.
- The contract files cannot see the project's own repository: until they are recordings, a project can drift without this suite noticing. Each project session must update its file with its change.
