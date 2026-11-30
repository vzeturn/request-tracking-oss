# Work that still needs the iMac, and how each moves to the cloud

RT-0305 (2026-11-20). The owner wants the cloud lane to run without the iMac. Every key is already in the projects'
cloud kits (ADR 0044); what is left is work that needs a machine or a service the cloud container does not have.
The cloud container has 4 CPU, 15 GB RAM, Linux, no local Docker daemon (remote Docker via `rt-docker-host`, RT-1042), no systemd, outbound HTTPS through a proxy.

| # | Work | Why the cloud cannot do it today | Plan to move it | Status |
|---|---|---|---|---|
| 1 | SQL Server tests (SEA-PMS, PadOrder, Check-In agent, Inventory, SEA-HLAPI agent) | No local SQL Server with the vendor schema | Empty clones `CT_SEA_FO/POS/BO` on the Fly demo SQL Server, login `cloud_test`, reached with `fly proxy` (SEA-PMS `docs/ops/cloud-test-sql.md`). Small-schema tests can also run SQL Server 2022 Developer inside the container (apt `mssql-server` + jammy `libldap-2.5`, start `/opt/mssql/bin/sqlservr` directly; verified 2026-11-20) | Done 2026-11-20: CT databases live on `sea-pms-demo-sql`, `CLOUD_TEST_SQL_*` + `FLY_API_TOKEN_SEA_PMS_DEMO_SQL` in the cloud kits of the 7 SQL projects |
| 2 | Testcontainers suites (Membership, Spa, E-Invoice `make gate`, wifi-hub DB tests) | No Docker daemon | Local Postgres 16 from apt (already the Membership/Spa cloud practice: `tools/cloud/localdb-apply.sh`); E-Invoice: point its test helper at a local Postgres the same way, then run `make gate` minus the container start | Membership/Spa done; E-Invoice needs the same switch. Since 2026-11-24 (RT-1042) every cloud session also has real Docker: shared Fly host `rt-docker-host` over an HTTPS tunnel (`docker-host.sh up`, docs/DOCKER_HOST.md), so Testcontainers suites run unchanged |
| 3 | iOS builds and App Store upload (guest apps) | Needs Xcode on macOS | Xcode Cloud (Apple's hosted macOS, 25 compute hours a month included in the Apple Developer Program, no new spend). One-time owner step, then the cloud drives it: see "iOS builds on Xcode Cloud" below. Android and web builds already run in the cloud | Path chosen 2026-11-21 (RT-0485); waits on the owner's one-time setup |
| 4 | On-site SQL Server and devices at a hotel (agent install, POS printers, ZKTeco readers, MikroTik routers) | Physical network of the hotel | Agents already self-update from their hubs; first install stays a one-liner a hotel staff member runs. Nothing for the iMac to do except remote support sessions | Not an iMac job; owner or hotel staff |
| 5 | Windows-only tests (agent installer, DPAPI, Windows service, Vigil `vigil-win --features integration`, WPF screenshots) | Linux container | Throwaway AWS EC2 Windows Server 2022 per run: the kit's `AWS_*` key (IAM user `rt-cloud-windows`: ap-southeast-1 only, t3.large–2xlarge, terminate only instances tagged `rt-cloud=windows`, S3 only `rt-win-*` buckets). Steps in the kit bundle `home/.config/aws-rt-windows/README.txt`: presigned S3 zip in, PowerShell user-data builds/tests, presigned zip out, instance shuts down and terminates, bucket deleted | Done 2026-11-21 (RT-0423) for `store-pos`, `acme-bfcheck`; `acme-inventory` added (RT-0475); add other Windows projects to the kit script when they need it |
| 6 | Sign-ins bound to the owner's devices (Apple ID, Google Play console, Cloudflare dashboard with passkey) | Need the owner's device | API keys where the service offers them (App Store Connect API key, Play service account) go into the kits; anything else stays with the owner | Partly done (Cloudflare and Fly by token) |
| 7 | Long-running local services the iMac hosts (RT watcher, OrbStack containers) | The iMac is the host | The hub dispatches cloud sessions itself (ADR 0045); nothing else must stay on | Done |
| 8 | Creating a new Fly app, a first deploy, a per-app deploy token | — | Kits of projects with Fly apps carry `FLY_ORG_TOKEN` (org `app-151`, `personal` for channel-link-sync), so the cloud creates apps itself. A missing `FLY_API_TOKEN_<APP>` is minted by the hub on `request_capability` (ADR 0071). Deploy from the cloud with `fly deploy --remote-only --depot=false`: the Depot builder's gRPC is blocked by the proxy, Fly's own builder is not | Done 2026-11-21 (RT-0423, RT-0485): verified from a cloud session by creating `rt-probe-0485`, minting its token through the hub code, a first deploy with `--depot=false` (served `rt-0485 probe ok`), then destroying the app |

Since RT-0451 (ADR 0069) a cloud session has the iMac's full authority: every iMac MCP tool for any request and any
project, and its own project's kit (`cloud_secrets`; since RT-0514 / ADR 0078 another project's kit is refused (during the development phase, ADR 0128, it is read and logged), and
`set_cloud_kit`, `request_capability`, policy changes and console handovers wait for the owner's one tap). Missing permission or access (not a
key): the session grants it itself when a kit key allows, otherwise calls `request_imac_access`. The hub files a
permission request that is already approved and that the iMac or any cloud session takes; only `physical=true` (a need
for the physical iMac) marks it "Bắt buộc iMac xử lý". The blocked request waits on it and resumes by itself when it is
delivered (RT-0427, ADR 0067). The owner can also mark any request "Bắt buộc iMac
xử lý" on its page.

Keys: the hub's cloud kit is the source (`docs/KEY_SOURCE.md`); a key rotated anywhere is written there.

When a request is blocked only by row 3 (until Xcode Cloud is set up) or row 6, the cloud session parks it with "[cần iMac]" as the brief says. Nothing else in this table needs the iMac.

Since RT-0309 (ADR 0052) the hub cron is the only cloud dispatcher; the watcher no longer runs `claude --cloud`.

## Switching the iMac off (RT-0482, 2026-11-21)

- Shut the iMac down normally (menu Shut Down, not the power button): launchd sends SIGTERM to the watcher, which calls
  `watcher_checkin` with `offline: true`. The hub then stops counting the machine as live, frees its claim leases and
  sends no "watcher silent" alert. The next normal check-in puts it back quietly.
- Key needs (`request_capability`) no longer need the watcher: the hub copies the key at once from another kit
  (the `request-tracking` kit is the keyring, searched first; exact name or `NAME_<PROJECT>`). Needs no kit has go to
  the watcher while one is live, else straight to the owner as one question.
- iMac LaunchAgents and what happens while it is off:

| LaunchAgent | Off means | Plan |
|---|---|---|
| `vn.example.rt-watcher` | No labor auto-log from iMac transcripts | Hub covers dispatch and kit supply, mints `FLY_API_TOKEN_<APP>` itself (ADR 0071) and snapshots every project's knowledge from GitHub when its default branch moves (hourly cron `github_knowledge`, `GH_TOKEN` of the keyring kit) |
| `vn.demospa.app-release-status`, `vn.demospa.gcp-usage` | Store release and GCP usage checks pause | Move to a Cloudflare cron Worker (spa-membership request) |
| `vn.sr.cost-statement` | The old SR Cost Calculator statement pauses | Replaced by the hub's 8-hourly `cost_rollup` (RT-0391): the hub records every project's costs itself; the launchd job, the SessionEnd hook and chiphi.hubsite.example were removed 2026-11-23 |
| hubsync | iMac-only | Nothing to do |
| Worker sessions (Code Mode, no Remote Control since RT-1074) | iMac runs Code Mode; cloud routines run classic | The nested cloud Code Mode of RT-1076 was removed by RT-1301 (ADR 0147) |
| Fable sessions (RT-1301) | Critical work runs in the cloud on Opus instead | Fable runs on the iMac only: while it is online the hub marks critical work `requires_imac` (`imac_pref = 5`) and the watcher opens a Fable session; the mark comes off when the iMac signs off (ADR 0147) |

## Cloud dispatch off (RT-1312, 2026-11-26)

The owner turned the cloud lane off for RT work: setting `cloud_dispatch_off` (tool `set_cloud_dispatch`, ADR 0150).
While it is on, the hub wakes no routine (standby, events, roadmap, canary), answers cloud sessions with a gated
idle, and lets the iMac watcher claim every request, including those that used to be "cloud first". The cloud code and
kits stay as they are. `set_cloud_dispatch off=false` turns the cloud back on. Capacity is then the iMac's, about 5
sessions, and the weekly reserve defers normal work.

## iOS builds on Xcode Cloud (RT-0485)

Xcode Cloud is Apple's hosted macOS CI; 25 compute hours a month come with the Apple Developer Program the owner already
pays for. A workflow can only be created the first time from Xcode, so one step stays with the owner, once per app:

0. (Cloud session, committed in the app repo, no Mac needed.) The guest apps are Flutter, which Xcode Cloud does not
   install: add `ios/ci_scripts/ci_post_clone.sh` (executable) that clones the Flutter version the repo pins, then runs
   `flutter precache --ios`, `flutter pub get`, `flutter build ios --config-only --release` with the app's
   `--dart-define`s, and `cd ios && pod install`. Without it the first Xcode Cloud build fails.
1. In Xcode on the iMac (or any Mac): open the guest app, Product > Xcode Cloud > Create Workflow; grant Xcode Cloud
   access to the GitHub repo; keep the default "Archive - iOS" action with "TestFlight (Internal Testing Only)".
2. In App Store Connect > Users and Access > Integrations: create an App Store Connect API key (role App Manager) and
   put `ASC_KEY_ID`, `ASC_ISSUER_ID` and `ASC_KEY_P8` (the .p8 text) into the project's cloud kit.

After that no Mac is needed: a push to the workflow's branch starts a build, and a cloud session can start one, read its
status and download logs through the App Store Connect API (`POST /v1/ciBuildRuns` with the workflow id, then
`GET /v1/ciBuildRuns/{id}`), signed with the kit's API key. Upload to TestFlight is part of the workflow.
