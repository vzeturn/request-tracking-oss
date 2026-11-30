# Key source: the hub's cloud kit (RT-0308, ADR 0051)

Each RT project has one cloud kit on the hub (sealed with `OPS_VAULT_KEY`). It is the source of every key the work on
that project needs; files on the iMac are copies pulled from it.

## Commands (iMac, `python3 agent/kit.py ...`)

| Need | Command |
|---|---|
| See names and who changed/read what | `kit.py log <project>` |
| Get the keys onto the iMac | `kit.py pull <project> [NAME ...]` → `~/.config/rt-kits/<project>.env` (0600); `--bundle DIR` unpacks `SECRETS_BUNDLE_TGZ_B64` |
| Rotate / add one key | create the new key, then `printf %s "$NEW" \| kit.py put <project> NAME` |
| Drop a key | `kit.py rm <project> NAME ...` |
| Which key is it? (before guessing an account or token) | `kit.py find <term> [--project P]`, or MCP `find_key(term)`: description, expiry, last probe, Cloudflare account -> roles |
| Describe a key (no value) | `kit.py describe <project> NAME --provider ... --purpose ... --used-where ...`, or `meta` on `set_cloud_kit` |
| Put a file into the bundle | `kit.py add-file <project> <bundle/path> <local file>` (other members, symlinks included, kept) |

A cloud session rotating a key writes it the same way through the watcher (it has no `set_cloud_kit`): it reports the
new value's location in its request, never the value; the iMac or owner puts it. Values are never printed, committed or
posted.

## Missing keys: capability supply (ADR 0057)

A session missing a key or key file calls `request_capability`; the request waits on the hub. Each watcher round,
`agent/capability.py` supplies open needs of every project from `~/.config/rt-kits/sources.json`
(`{"secrets": {NAME: {"file"|"env"|"cmd": ...}}, "files": {"bundle/path": "local path"}}`), the watcher's environment,
another project's kit, or a `$HOME` path in the hint, then resolves the need; the request resumes when none is left.
Needs no source has go to the owner as one question.
Since RT-0482 the hub first copies the key itself, the moment the need is filed, from another project's kit
(the `request-tracking` kit is the keyring and is searched first; exact name, or `NAME_<PROJECT>`); the request then
keeps running. With no live watcher, what is left goes straight to the owner. Add a source to the registry once and every project gets it.
A missing permission or access that is not a key goes through `request_imac_access` instead: an approved request
marked "Bắt buộc iMac xử lý" that the iMac grants with full authority (ADR 0067).

Source kinds in `sources.json` (2026-11-21):

- `{"file": path}`, `{"env": VAR}`, `{"cmd": "..."}`: a local file, the watcher's environment, a command's stdout.
- `{"env_file": [path, VAR]}`: one `VAR=` line of a local env file (`export` and quotes allowed), e.g. `~/.config/einv/root.env`.
- `{"kit": [project, NAME]}`: a name already in another project's kit.
- `NAME_<PROJECT>` with no entry: `NAME` from that project's kit (`CF_ACCESS_TEST_CLIENT_ID_SEA_PMS`).
- `FLY_API_TOKEN_<APP>`: a fresh deploy token for `<app>` (`FLY_API_TOKEN_ACME_INVENTORY` -> `acme-inventory`).
- Files: a path string, or `{"compose": {VAR: entry}}` to build a `VAR=value` env file from the entries above.

Kit files are capped at 40 KB. Larger files (design images, fixtures) go into the project repo through a PR
(for example `docs/design/<request>/`), not the kit.

## Shared cloud environments: kit keys (RT-0479)

An interactive cloud session that the hub did not dispatch (no request, so no pass), such as the designer's sessions
in a shared Claude environment, loads one project's kit with a kit key:

- Issue: MCP `kit_key {action: "issue", project_id, label}` (owner or iMac). The key `kk_<id>_<secret>` is shown once;
  the hub keeps only its SHA-256. Put it in the Claude environment as the variable `RT_KIT_KEY`.
- Load: `curl -fsSL https://rt.hubsite.example/cloud/kit.sh | bash` (the project repo's SessionStart hook) writes
  `~/.config/rt-kit/kit.env` (0600), exports it into the session through `CLAUDE_ENV_FILE`, prints names only.
- Every read is in `kit.py log <project>` as `kitkey:<label>`; `kit_key {action: "revoke", key_id}` ends one at once.

| Project | Kit key label | Environment |
|---|---|---|
| design-hub | design-env | Claude cloud environment of the shared account (designer) |

## Fly tokens

- Kits hold deploy tokens per app only: `FLY_API_TOKEN` (first app) and `FLY_API_TOKEN_<APP>`. No `FLY_ORG_TOKEN`.
- A revoked `FLY_API_TOKEN_<APP>` is replaced by asking for it again with `request_capability`: the hub (from a kit
  `FLY_ORG_TOKEN`, now in request-tracking, sea-pms and acme-checkin) and the iMac watcher mint a fresh deploy token
  even when the kit holds the name (RT-1068). Never ask the owner for a Fly token.
- New app for a project: on the iMac, `fly apps create <app> -o app-151`, then
  `fly tokens create deploy -a <app> -x 8760h -n rt-cloud-kit-<app> | tail -1 | kit.py put <project> FLY_API_TOKEN_<APP>`.
- Disposable machines (gate, cross-build) run inside a pre-created app with that app's deploy token:
  `fly machine run <image> --rm -a <app> ...`; the machine is destroyed when the command exits.

| Project | Fly apps (deploy tokens in the kit) |
|---|---|
| sea-pms | sea-pms-demo, sea-pms-demo-sql, sea-pms-gate, sea-pms-ct-proxy |
| acme-einvoice | app-einvoice, einv-backup, acme-einvoice-gate |
| dev-library | dl-xbuild |
| spa-membership | demo-spa-hub, app-membership-hub |
| harbor-membership | app-membership-hub |
| acme-checkin | app-arrival |
| pad-order | app-padorder-demo |
| channel-link-sync | sea-hl-hub (org personal) |
| store-pos | storepos-hub (its Fly secrets are also mirrored in the kit, see below) |
| 7 SQL projects | + FLY_API_TOKEN_SEA_PMS_DEMO_SQL (CT_* tests, until the SQL-only proxy of RT-0312 replaces it) |

StorePos keeps its own keys as Fly secrets on `storepos-hub` (the `scripts/Vault.ps1` source: `STOREPOS_VAULT_SEED_<BRAND>`,
`STOREPOS_VAULT_RELEASE_KEY` and the hub's `Hub__*` settings). They are mirrored into the store-pos kit under upper-case names
(`Hub__R2__SecretAccessKey` → `HUB__R2__SECRETACCESSKEY`; .NET configuration keys are case-insensitive, so the
upper-case name works as an environment variable). `sources.json` resolves each name from `storepos-hub` with
`fly ssh console -C "printenv <name>"`, so a rotated value is picked up by `kit.py put` again from the same source.

## Key registry (RT-1119)

The kit stores values; the registry stores what each key is. Per name: provider, account_id, resource, purpose, scope,
used_by, used_where, check_how, issued_by (never a value); expiry and the last probe come from the daily sweep
(`kit_key_expiry_status`). `set_cloud_kit` takes `meta {NAME: {...}}` and answers `missing_meta`: names still lacking
provider, purpose or used_where. `cloudflare_accounts [{account_id, label, roles, note}]` records which of the Cloudflare
accounts holds Access, R2 or Workers; `find_key` and `get_project_ops` return it. Before concluding that a token,
service token or account does not exist, run `find_key`.
