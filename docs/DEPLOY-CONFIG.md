# Deployment config: template in the repo, overlay outside it (RT-1541)

The repo holds nothing that belongs to one deployment. `wrangler.jsonc` is **generated** and git-ignored:

```
wrangler.template.jsonc   committed   bindings every copy needs (D1, R2, queue, Durable Objects, assets), empty vars
+ overlay                 private     account_id, route, D1 database_id, Access team and audiences, runner and routine
                                      URLs, the ops bindings of this deployment's projects (vpc_services / services)
= wrangler.jsonc          generated   node scripts/wrangler-config.mjs   (pnpm config)
```

## Where the overlay comes from

In this order (`scripts/wrangler-config.mjs`):

1. env `RT_WRANGLER_OVERLAY`: JSON(C) text or its base64. A cloud session gets it from the project kit.
2. env `RT_WRANGLER_OVERLAY_FILE`: path of a JSON(C) file.
3. `deploy/secrets/wrangler.overlay.jsonc` of this checkout, then of the main checkout (so a git worktree needs no copy).

The merge is simple: objects merge key by key, arrays and scalars replace, `null` removes a template key.

With no overlay the template alone is rendered. That is enough for the tests, for `wrangler dev` and for a first deploy
of your own copy; it is refused for anything that acts on the real hub: `pnpm run deploy` and `pnpm db:migrate` render
with `--require-overlay`, which also checks the result (`deployProblems` in `scripts/wranglerConfigCore.mjs`):
account and database set, `PUBLIC_URL` an https origin, `BILLED_ORG` set, all four MCP doors enforced with an audience and none left in
the log phase (RT-0781), and `OPS_VPC_BINDINGS` listing exactly the `OPS_*` `vpc_services`.

## Changing config

- Something every copy needs (a new binding, a new var with a neutral default): edit `wrangler.template.jsonc`.
- A value of this deployment: edit the overlay, then update the kit copy (`RT_WRANGLER_OVERLAY`, base64 of the file)
  so cloud sessions and a rebuilt machine get the same config. The overlay is not in git: say what changed in the
  request's work log, since the deploy's risk class no longer sees it.
- Semantic search (RT-1688, optional): create the index once, with its metadata indexes **before** any vector is
  stored, then bind it in the overlay as `"vectorize": [{ "binding": "REQUEST_VECTORS", "index_name": "rt-requests" }]`:
  `wrangler vectorize create rt-requests --dimensions=1024 --metric=cosine`,
  `wrangler vectorize create-metadata-index rt-requests --property-name=org --type=string` and the same for
  `project_id`. Without the binding search is keyword-only.
- A new ops console behind Workers VPC: add its `vpc_services` entry **and** its name to `vars.OPS_VPC_BINDINGS` in
  the overlay (the render refuses a mismatch).

## Deployment identity

`src/` names no deployment (RT-1541): its host, partner, projects, Fly organisation and links come from these
`vars` (typed in `src/env.ts`, read through `src/deployment.ts`). Each is empty in the template, and empty means the
neutral default below. Set the real values in the overlay.

| Var | What it sets | Empty / unset |
|---|---|---|
| `PUBLIC_URL` | The hub's https origin; also the base of the lead.sh / bootstrap URLs, the evidence predicate and build type, and the host `deploy_log` names | `http://localhost:8787` |
| `BILLED_ORG` | The organisation billed for the hub's costs: it sees the cost pages, gets the monthly invoice and carries the shared cloud lines | no partner sees billing; **a deploy refuses it** |
| `PARTNER_NAME` | The partner's name in user-facing text (sign-in errors, the console page title, roadmap labels, the cost basis line, the weekly self-improvement prompt) | "đối tác" / "partner" |
| `TEST_EMAIL_DOMAIN` | E-mail domain of the AI screenshot test accounts | `test.<host of PUBLIC_URL>` |
| `INTERNAL_DOMAINS` | Comma list of the deployment's own domains (subdomains included) a verifier may never call | only the `PUBLIC_URL` host (always internal) |
| `CLOUD_COST_CONFIG` | JSON `{"billed_fly_org": "...", "app_projects": [["<regex>", "<project>"], ...]}`: the Fly organisation billed and which Fly app belongs to which project | no Fly organisation, no app mapped; invalid JSON is logged (`cloud_cost_config_invalid`) and read as empty |
| `UI_REVIEW_PROJECTS` | Projects of the weekly UI review and the customer guide while settings `ui_review_projects` / the guide's own are unset | none |
| `LOG_SWEEP_PROJECTS` | Projects the log sweep watches while setting `log_sweep_projects` is unset | none |
| `COMPAT_PROJECT` | The project nightly compatibility reports (`<project>.compat/v1`) are filed on | reports are refused |
| `COMPAT_ALERT_TITLE`, `COMPAT_ALERT_INTRO`, `COMPAT_RERUN_HINT` | Fallback title, first line and rerun hint of a compatibility alert | neutral texts |
| `ROADMAP_ARTIFACT_URL` | claude.ai link of the shared roadmap artifact | the roadmap sync is off |
| `CLOUD_BRIEF_SITE_NOTES`, `CLOUD_BRIEF_LEAN_NOTES` | Deployment notes of the cloud brief and the lean brief (test databases, scratch Docker host); `{hub}` = PUBLIC_URL | a neutral Docker line / none |
| `BACKUP_DRILL_KEYS`, `BACKUP_DRILL_NOTES` | The kit keys the weekly backup drill loads, and an extra line of its hand-over step; `{hub}` = PUBLIC_URL | the read-only keys `scripts/backup-drill.targets.json` names / none |
| `LEGACY_SYSTEM_NAMES` | Comma list of legacy systems a partner_check reconciles against (partner group 5) | none |
| `ROUTINE_ORGS`, `ROUTINE_ORGS_2` | Organisation lane of routine accounts 1 and 2 | the account works every organisation |

Migrations 0036 and 0048 seed the AI test accounts under the original deployment's test domain; a copy on another
host either sets `TEST_EMAIL_DOMAIN` to that domain or seeds its own `ai-shot-*` accounts.

## Your own copy

To try it on your machine first, `pnpm install && pnpm setup:local` is enough (README, "Working on it"). To deploy in
one command (R2 and Queues must be enabled on the account; `wrangler login` first):

```sh
pnpm install
pnpm setup:cloud --owner you@example.com      # creates D1, R2, queue and the overlay, migrates, deploys, prints a sign-in link
```

It can be run again after a failure, and `node scripts/teardown-cloud.mjs` removes a test copy (docs/RUNBOOK.md). The
same steps by hand:

```sh
pnpm install
wrangler d1 create rt-db            # put the id into your overlay: d1_databases[0].database_id
wrangler r2 bucket create rt-attachments
wrangler queues create rt-events
mkdir -p deploy/secrets && $EDITOR deploy/secrets/wrangler.overlay.jsonc
pnpm config && pnpm db:migrate && pnpm run deploy
```

A minimal overlay:

```jsonc
{
  "account_id": "<your Cloudflare account id>",
  "d1_databases": [{ "binding": "DB", "database_name": "rt-db", "database_id": "<id from d1 create>", "migrations_dir": "migrations" }],
  "vars": { "PUBLIC_URL": "https://<your-hub-host>", "BILLED_ORG": "<org id>", "ACCESS_TEAM_DOMAIN": "<team>.cloudflareaccess.com", "ACCESS_AUD": "<aud>",
            "MCP_ACCESS_AUD": "<aud of the MCP doors app>", "MCP_ACCESS_ENFORCE": "mcp,cloud,inspect,partner" }
}
```

Secrets (API keys, tokens, signing keys) were never in this file: they are Worker secrets (`wrangler secret put`) and
local files under `deploy/secrets/`.

## Scripts and agents

Outside `src/` nothing names the deployment either (RT-1541, B3): scripts, agents and the files the hub serves under
`/cloud/` read the hub origin and the cloud names from env, the rendered `wrangler.jsonc` or
`deploy/secrets/<name>.env`. There is no domain default: a script that finds none stops with one line naming the
variable to set. Examples below use `rt.example.com`.

| Variable / value | Read by | Falls back to | Example |
| --- | --- | --- | --- |
| `RT_URL` | `scripts/deploy.mjs`, `canary.mjs`, `perf-gate.mjs` (via `scripts/hubUrl.mjs`), `device-link.sh`, `discord-setup.sh`, `cost-refresh.sh` (via `scripts/hub-url.mjs`) | the https `PUBLIC_URL` of the rendered `wrangler.jsonc` (`pnpm config`) | `RT_URL=https://rt.example.com` |
| `RT_URL` | `agent/ai_usage_push.py`, `claude_limits_push.py`, `cloud_lane.py` | `mcpServers.rt.url` of `~/.claude.json` without `/mcp` (what the watcher uses) | same |
| `RT_URL` | `agent/cloud_limits_push.py` (downloaded by `lead.sh`, which passes it) | none | same |
| `RT_PUBLIC_URL` | `scripts/pms-compat-nightly.mjs` | the rendered `wrangler.jsonc` | `RT_PUBLIC_URL=https://rt.example.com` |
| `RT_HUB` | `scripts/ux_audit.py`, `load/hub-smoke.js` (`pnpm load:smoke`) | none | `RT_HUB=https://rt.example.com pnpm load:smoke` |
| `RT_HUB` | `web/public/cloud/lead.sh`, `kit.sh` (override) | the rendered placeholder below | — |
| `HUBSYNC_HUB` / `--hub` | `agent/hubsync/hubsync.py`, `agent/hubsync/bootstrap.sh` | none for `hubsync.py`; the rendered placeholder for the served `bootstrap.sh` | `--hub https://rt.example.com` |
| `__RT_PUBLIC_URL__` | every file under `web/public/cloud/` and `agent/hubsync/bootstrap.sh` | rendered to `PUBLIC_URL` of `wrangler.jsonc` by `scripts/render-public.mjs` | `https://rt.example.com` |
| `RT_CONFIG_REPO_URL` | `web/public/cloud/bootstrap.sh` (the Claude Code config repo) | `https://github.com/<owner of origin>/claude-code-config` | `https://github.com/example-org/claude-code-config` |
| `FLY_ORG`, `RUNNER_GIT_EMAIL` | `deploy/code-runner/deploy.sh` from `deploy/secrets/code-runner.env`; `server.mjs` reads `RUNNER_GIT_EMAIL` | no org check; `noreply@localhost` | `FLY_ORG=example-org`, `RUNNER_GIT_EMAIL=hub@example.com` |

The placeholder render:

- `pnpm build:web` runs `vite build`, then `node scripts/render-public.mjs` renders `web/dist` and fails while a
  placeholder is left. `scripts/deploy.mjs` runs `render-public.mjs --check` again before it uploads.
- With the template alone (`pnpm config` without an overlay) it renders to `http://localhost:8787`, which suits
  `pnpm dev`. `pnpm dev:web` serves `web/public` unrendered: the cloud scripts there show the placeholder and are
  not for running.
- `agent/hubsync/build.sh` renders `bootstrap.sh` next to the zipapp in `dist/`; upload that copy to R2
  `sync/public/bootstrap.sh`, never the committed one (it refuses to run unrendered).
- One file by hand: `node scripts/render-public.mjs --file IN --out OUT`.

Generic names (the `rt-code-runner` and `rt-docker-host` app names, LaunchAgent labels already installed on
machines) stay; data files that name the deployment (ops library contracts, perf budgets, backup drill targets, e2e
fixtures, UI texts) are rewritten by the public export map ([docs/PUBLIC-EXPORT.md](PUBLIC-EXPORT.md)).
