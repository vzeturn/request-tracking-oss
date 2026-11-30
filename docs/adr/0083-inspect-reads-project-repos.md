# ADR 0083: the inspection console reads project repositories

Status: accepted (RT-0458, 2026-11-21). Extends ADR 0037 and ADR 0049 (read-only inspection console).

## Context
The hub's own assistants (ops agent, acceptance check) read live data through `/mcp/inspect`, but could not read the
documents and ADRs in a project's GitHub repository, nor its change and deployment history (CHANGELOG, merged PRs,
deployments). They were blocked on RT-0454 for that reason.

## Decision
- Two read tools in `src/mcp/inspectRepo.ts` over `src/services/repoRead.ts`: `repo_file {project, path, ref?}` (a text
  file, 60 KB cap marked truncated, or a directory listing) and `repo_changes {project, kind, number?, path?, limit?}`
  (`pulls` merged PRs, `pull` one PR with capped body and changed files, `commits` optionally by path, `deployments`,
  `releases`; limit 1-30).
- The repository is `projects.github`; the token is the keyring kit's `GH_TOKEN`, the same one the knowledge snapshot job
  uses. No new secret or env var. GitHub is only read.
- Refused: absolute paths, `..`, and secret-looking paths (`.env*`, `secrets/`, `deploy/secrets/`, `*.pem`, `*.key`,
  `*.p12`, `*.pfx`, `id_rsa*`, `.dev.vars`; such names are also hidden from directory listings); binary files. Text is
  redacted with the knowledge snapshot's redaction.
- A missing token, a project without a repository or a GitHub error is a coded tool error (`NO_TOKEN`, `NO_REPO`,
  `NOT_FOUND`, `GITHUB_ERROR`, `GITHUB_UNREACHABLE`), logged as structured JSON, never an empty list.
- Each call writes one `inspect_reads` row (request 0, `project:path` or `project:kind` as detail).
- Availability follows every other inspect tool: the assistants may call a tool only when the project's tool policy
  lists it in `read_tools` (`toolsetFor`), so the hub project's `read_tools` must include `repo_file` and `repo_changes`.

## Consequences
The assistants can verify a delivery against the repository's ADRs and history without a person pasting them. Private
repositories are readable to the extent the hub's `GH_TOKEN` can see them; the secret-path refusal and redaction are the
guard against leaking credentials, not a promise that no sensitive text exists in a repository.
