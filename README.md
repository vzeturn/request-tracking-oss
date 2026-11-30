# Request Tracking

Where a partner files change requests, feature requests and UI requests for every partner
project, the owner approves them (web or Discord), the coding agent on the iMac picks them up over MCP and
reports progress, solution and result back, and both sides see the monthly cost.

Everything runs on Cloudflare: one Worker (`src/`, Hono) with the React SPA as static assets (`web/`), D1
`rt-db`, R2 `rt-attachments`. Sign-in: e-mail one-time code through Cloudflare Access at `/login`, then the
Worker's own 30-day session; the owner's devices use one-time device links (ADR 0003).

| Door | Path | Authentication |
| --- | --- | --- |
| Web + API | `/`, `/api/*` | Worker session cookie (from `/login` or a device link); the `users` table decides the role |
| MCP (coding agent) | `/mcp` | Bearer `RT_MCP_TOKEN` |
| Discord | `/discord/interactions` | Ed25519 signature, user id in `DISCORD_OWNER_IDS` |
| Coding-session AI usage | `/api/ingest/ai-usage` | Bearer `RT_INGEST_TOKEN` (`agent/ai_usage_push.py`, hourly from the watcher; ADR 0066) |

## Working on it

```sh
pnpm install
pnpm typecheck && pnpm test     # D1 is faked over node:sqlite, no network
pnpm dev                        # Worker; pnpm dev:web for the SPA with HMR
pnpm db:migrate && pnpm deploy  # production
```

A fresh clone runs locally with no cloud account and no private file:

```sh
pnpm install && pnpm setup:local   # .dev.vars (dev sign-in as owner@example.com), local D1, sample project
pnpm build:web && pnpm dev:local   # http://localhost:8787
```

`dev:local` is `wrangler dev --local`: bindings that only exist on Cloudflare (Workers AI) are off, so no login is
asked for. To deploy your own copy on a Cloudflare account in one command: `pnpm setup:cloud --owner you@example.com`
([docs/DEPLOY-CONFIG.md](docs/DEPLOY-CONFIG.md), "Your own copy"). Every ready-made command with its parameters is in
[docs/RUNBOOK.md](docs/RUNBOOK.md). `setup:local` keeps an existing `.dev.vars`, touches nothing remote and can be run again; `--no-sample` skips the
made-up organisation, project and request of `scripts/sample-data.sql`.

Secrets live in `deploy/secrets/` (gitignored) and as Worker secrets; none are in the wrangler config. `wrangler.jsonc` itself is generated from `wrangler.template.jsonc` and a private overlay ([docs/DEPLOY-CONFIG.md](docs/DEPLOY-CONFIG.md)).
Device notifications (Web Push, RT-0366 L4) need three Worker settings: `VAPID_PUBLIC_KEY` (base64url of the
uncompressed P-256 public point), `VAPID_PRIVATE_KEY` (secret: JWK JSON or base64url private scalar `d`) and
`VAPID_SUBJECT` (`mailto:` or `https:` contact). Any of them unset turns push off; rotating the key pair makes every
browser subscribe again the next time "Bật" is pressed.
Scripts, agents and the files served under `/cloud/` take the hub origin and the cloud names from env or
`deploy/secrets/` too ([docs/DEPLOY-CONFIG.md](docs/DEPLOY-CONFIG.md), "Scripts and agents"); a public copy of the
repository is made by [docs/PUBLIC-EXPORT.md](docs/PUBLIC-EXPORT.md).
Discord wiring: [docs/DISCORD_SETUP.md](docs/DISCORD_SETUP.md). Console MFA enrolment guide (Vietnamese): [docs/CONSOLE_MFA_ENROL.md](docs/CONSOLE_MFA_ENROL.md). Decisions: [docs/adr/](docs/adr/). Hub AI code workspace: [ADR 0163](docs/adr/0163-hub-code-workspace.md). Hub AI as owner proxy (owner's thresholds, self-accept with post-release watch, daily zero-touch report): [ADR 0167](docs/adr/0167-hub-owner-proxy.md). Hub ships its merges (repo gate on the code runner, version check, verify on the running product, deliver): [ADR 0168](docs/adr/0168-hub-ships-its-merges.md). How RT runs AI-driven work, with templates for other projects: [docs/PLAYBOOK.md](docs/PLAYBOOK.md).

## Workflow

`submitted → approved → in_progress → delivered → accepted`, with `needs_info`, `rejected`, `cancelled`.
Rules per action (who, from which status, whether a note is required) are in `src/shared.ts` (`RULES`) and
are the single source for web, Discord and MCP.
A closed request can be reopened with a note and returns to `submitted`. The requester is e-mailed on every
change they did not make (Cloudflare Email Sending, sender `EMAIL_FROM`); see ADR 0004.

## UI

The "Đêm Hội An" design language of the owner's hub sites; tokens in
`web/src/tokens.css`, components use roles only. Light ("Bình minh") and dark ("Hoàng hôn") themes.

## rt-watcher (iMac)

`agent/install.sh` installs the launchd agent `vn.example.rt-watcher`: it starts at login, polls the approved
queue every two minutes over plain HTTP and, when a request is waiting, runs a Haiku session that messages
the Claude Code session open in the project's repository (or the watcher starts one). Log:
`~/Library/Logs/rt-watcher.log`; state: `~/Library/Application Support/rt-watcher/`;
`agent/install.sh --remove` uninstalls it. Design and limits: ADR 0005.

The same hand-off goes out for a request left "in progress" with no update for 45 minutes and no waiting
state (`RT_WATCH_STALE_AFTER`, seconds) and for a delivery nobody checked after 15 minutes
(`RT_WATCH_CHECK_AFTER`); an unanswered nudge is repeated hourly (`RT_WATCH_NUDGE_RETRY_AFTER`), three times
at most, then reported to the owner as an internal comment (ADR 0006).

To save resources the watcher also stops sessions of registered projects that have been idle for 3 minutes
(`RT_WATCH_IDLE_STOP_AFTER`, seconds; 0 turns it off). The conversation is kept and can be resumed; when a
request needs work again the watcher starts a fresh Remote Control session. Sessions in this repository and in
folders that are not registered on RT are never stopped.
