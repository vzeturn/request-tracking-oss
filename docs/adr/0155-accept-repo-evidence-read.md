# ADR 0155: Read-only repository evidence for the AI acceptance check

- Status: accepted (2026-11-28, RT-1458). Builds on ADR 0154 (evidence), ADR 0083 (read-only repository tools), RT-1443
  (command logs as redacted text).

## Context

RT-1390 stalled: the AI check twice marked "ItemTimeDef explained with a reason" as not met because nobody could show the
coverage-gaps re-run. The owner (28/11) ruled that the hub grows the capability itself, with least privilege, audit, no
write access and no AI promoting a failed line without real proof (OWASP A01/A09, ISO 27001, ISO 42001).

## Decision

- **Two read-only evidence paths, both graded by the check, neither a claim.**
  1. A new hub tool `read_repo_evidence` (`src/services/acceptRepoEvidence.ts`) re-reads the coverage matrix or gap
     report COMMITTED in the project's repository. Bound to the project of the request under check, default branch only
     (no ref argument), allowlisted paths only (text files named coverage / gaps / matrix under `docs/`, `reports/`,
     `evidence/`, `scripts/schema/`, or at the root), secret-looking paths and binaries refused, text redacted, framed as
     untrusted data. Reuses the existing read path (`repoFile`, keyring kit `GH_TOKEN`): no new key, no write.
  2. A command log attached to the request as text is opened by `read_attachment` (RT-1443), secrets masked. The
     deliverer pastes the redacted log; the hub never runs the command.
- **Audit.** Every attempt (allowed, not allowed, rate limited, failed) is one `inspect_reads` row (tool
  `accept_read_repo_evidence`, actor `accept`, request id, `project:path`) written before the read, plus a log line; a
  failed audit write fails the read. Limits: 4 reads per check, 120 per hour.
- **Grading.** The acceptance prompt (`ACCEPT_REPO_RULE`) tells the model to grade a coverage line on the file's
  content: object under the explained/optional section with a reason is met; absent, unexplained or unreadable is "needs
  evidence", never inferred as met. The check cannot close a high-risk request by itself (unchanged routing, ADR 0029).

## Consequences

- RT-1390 (and similar "re-run the matrix" lines) can be graded once the project commits its matrix output at an
  allowlisted path. A project that does not commit it still needs the pasted redacted log.
- Widening the allowlist is a code change reviewed with the threat model; a path off the list is refused and logged.
- The hub token stays the existing keyring `GH_TOKEN` (read scope); this tool adds no capability beyond the path allowlist.
