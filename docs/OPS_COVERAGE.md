# Ops channel coverage (RT-0376)

The hub's ops agent can settle a no-code request only for a project handed over with `handover_project`: an https
admin MCP server, a key, a tool policy and a runbook. This table is the state on 2026-11-20 for the 24 projects on RT,
from each repository's deploy files (evidence column). Update it when a project gains or loses a channel.

## Has a channel (14)

acme-checkin, sea-pms, pad-order, spa-membership, acme-einvoice, request-tracking, dev-library, wifi-hub
(operator key `rt-hub-ops`, handed over 2026-11-20); site-backup (operator MCP `https://backupapi.sr.io.vn/mcp` on Worker
`sitebackup-hub`, Worker secret `MCP_OPERATOR_KEY`, 8 read + 2 audited write tools, RT-0380, handed over 2026-11-20); store-pos (operator MCP `https://pos.hubsite.example/mcp` on Fly `storepos-hub`,
Fly secret `Hub__Ops__OperatorKeys__0`, 9 read + 3 audited write tools, RT-0381, handed over 2026-11-20); harbor-membership (operator MCP
`https://app-membership-hub.fly.dev/mcp` on Fly `app-membership-hub`, Fly secret `Ops__OperatorKeys__0` (key `rt-hub-ops`),
9 read + 1 audited write tool, ADR-0120, RT-0386, handed over 2026-11-20); acme-shiftwork (operator MCP
`https://shiftwork-web.fly.dev/api/v1/ops/mcp`, proxied to Fly `shiftwork-api`, Fly secret `OPS_MCP_OPERATOR_KEYS` (key `rt-hub-ops`),
9 read + 1 audited write tool, RT-0378, handed over 2026-11-20); acme-inventory (operator MCP
`https://acme-inventory.fly.dev/mcp` on the Fly SaaS host `acme-inventory`, key `rt-hub` stored as a SHA-256 hash in
`platform.ops_key` (created with the on-machine `ops-key` CLI), 14 read + 1 audited write tool, 20 blocked, RT-0379, handed over 2026-11-21); channel-link-sync (operator MCP
`https://sea-hl-hub.fly.dev/mcp` on Fly `sea-hl-hub`, key `rt-hub` stored as a SHA-256 hash in Fly secret
`SEAHL_MCP_OPERATOR_KEYS`, 12 read + 3 audited write tools, 19 blocked, RT-0382, handed over 2026-11-20, live 2026-11-21).

## Deployed, no admin HTTP MCP yet (3)

Each needs its own admin MCP (read tools first, safe writes later), then a handover. The owner chose one request per
project (RT-0376, 2026-11-20).

| Project | Runs on | Evidence | Request |
| --- | --- | --- | --- |
| ad-manager | On-prem IIS `ad-manager` | `deploy/deploy.ps1` | RT-0383 |
| adms-attendance | AWS ECS (collector + console), IIS option | `deploy/aws/service.yaml` | RT-0384 |
| ops-dashboard | AWS Lambda URLs + Worker `ops-dashboard` | `infra/ops-dashboard.yaml` (has `/actions/*`, not MCP) | RT-0385 |

## Not applicable (7)

| Project | Why |
| --- | --- |
| acme-bfcheck | Windows desktop tool on the hotel LAN |
| app-design-system | Standards and tokens, nothing deployed |
| app-auth | Library (NuGet + npm packages) |
| claude-code-config | Dotfiles (chezmoi), nothing deployed |
| sr-vigil | Windows endpoint app; only local IPC |
| shared-core | Library (Go rules + test vectors) |
| network-operations | No repository |
