# ADR 0101: project kits are read from dl-vault, D1 stays as a checked fallback

Status: accepted (RT-0653, 2026-11-22). Part S3 of RT-0584. Builds on ADR 0044 (cloud lane and its kit), ADR 0051 (kit as
primary key source) and DevLibrary ADR 0005/0006 (dl-vault, OpenBao, owner-held seal).

## Context
Every project's cloud kit sits in D1 (`cloud_kits`), sealed with `OPS_VAULT_KEY`. dl-vault (`https://dl-vault.fly.dev`) now
runs with audit and R2 backups, a KV v2 mount `kv/`, and AppRoles cut by its administrator: `hub-ai` (read
`kv/data/{hub,projects,shared}/*`), `importer` (create/update the same paths, single-use secret id, 1 h token) and
`cloud-ai`. `kv/admin/*` (release signing keys, root tokens, cloud admin keys) is readable by none of them.

## Decision
- **Hub credentials.** Worker secrets `VAULT_ADDR`, `VAULT_HUB_AI_ROLE_ID`, `VAULT_HUB_AI_SECRET_ID`. Unset = D1 only, as
  before. `src/services/vaultClient.ts` does AppRole login and KV v2 read/write; errors carry path and status, never a
  token or value. The hub-ai token is cached per isolate until a minute before its lease ends, and renewed once on a 403.
- **One-time import.** MCP tool `vault_import_kits` (owner, iMac or cloud session): logs in once with the importer ids held
  in the request-tracking kit (`VAULT_KIT_IMPORTER_ROLE_ID/SECRET_ID`), writes every D1 kit to
  `kv/projects/<project_id>/kit`, reads each back with hub-ai and compares sha256 of the sorted name/value pairs. It also
  probes `kv/admin/probe` read and write with hub-ai; both must answer 403. The report holds counts, versions and digests.
- **Reading.** `cloud_secrets` takes the kit from `kitForSession`: Vault when configured and it holds the kit; while D1
  still has a copy, the two digests must match, else D1 wins (`d1_vault_drift`), because `set_cloud_kit` still writes D1
  only and hub-ai cannot write. Vault missing or failing falls back to D1 (`d1_vault_missing`, `d1_vault_error`); after a failure the isolate reads D1
  only for 60 s (`d1_vault_cooldown`), and each Vault call has a 3 s deadline. While D1 is the write side it decides what
  exists: no D1 kit (an emptied, i.e. revoked, kit) means no kit, even if Vault still holds an old copy
  (`kit_vault_orphan` is logged). The
  `cloud_kit_read` log line carries `source`. Hub-only names (ADR 0099) stay filtered whatever the source.

## Consequences
- A session gets the Vault copy only when it is identical to D1, so the import cannot hand out a stale key.
- Removing the D1 copies (RT-0653 step 4) needs a write path to Vault for kit changes first (`set_cloud_kit`,
  `request_capability` copies, rotation): hub-ai is read-only by design. Until then D1 remains the write side.
- Each importer secret id works once; a second import needs a new one from the dl-vault administrator.

## Amendment (slice 2, RT-0653, 2026-11-22): Vault is the write side, D1 keeps the index
- **Writer AppRole.** `hub-kit-writer`, cut by the dl-vault administrator: policy create/update on `kv/data/projects/*`
  and delete on `kv/metadata/projects/*`; no read, no `kv/admin`, no `sys/`. Its ids are the Worker secrets
  `VAULT_KIT_WRITER_ROLE_ID` / `VAULT_KIT_WRITER_SECRET_ID`. Its token is cached per isolate apart from hub-ai's and
  renewed once on a 403. Without both ids the hub behaves as before slice 2 for D1-sealed kits.
- **Write order.** `set_cloud_kit` and the hub's own merges (`request_capability` supply, rotation) build the new kit as
  before, then write Vault first: written with the writer, read back with hub-ai, sha256 compared. Only after that is the
  D1 row upserted, with `cipher = ''`, the names and `kit_sha256`. A refused or unconfirmed Vault write throws and D1 is
  left as it was.
- **Revoke order.** An emptied kit deletes the D1 row first, so the revocation is effective at once (the row gates
  existence), then deletes `kv/metadata/projects/<p>/kit` (every version). A failed Vault delete is logged
  (`kit_vault_delete_failed`) and answered `vault_deleted: false`; the orphan copy is never served.
- **`cipher = ''`** means the value is held in Vault; a non-empty cipher is a D1-sealed kit (`kit_sha256` NULL). Every read
  of a Vault-held kit (`openKit`, `kitForSession`, and so pull, kit keys, the ops relay and capability supply) checks the
  Vault copy's sha256 against `kit_sha256`.
- **No D1 fallback for Vault-held kits.** Vault not configured, cooling down, failing, missing the copy or holding a
  different one answers 503 `KIT_UNAVAILABLE` naming the project and the reason, never a stale or empty kit. Without the
  writer a Vault-held kit cannot be changed (503).
- **Removing the D1 copies.** MCP tool `vault_strip_d1_kits` (owner, iMac or cloud session; 1 to 50 project ids,
  `dry_run`) strips a D1-sealed copy only when the Vault copy matches by sha256, conditional on the old cipher; mismatch,
  missing copy, no kit or already stripped are skipped and reported. Run it per group of projects after a verified D1
  backup, dry run first. Logged as kit action `strip_d1` (migration 0098 adds `kit_sha256` and allows that action); the
  report and logs carry names, project ids and digests only.
- **Healing a lagging index.** If a Vault write succeeds but the D1 upsert is lost (D1 error, or two writers of the same
  kit racing), Vault holds a kit whose sha256 differs from `kit_sha256`: reads fail closed (503, the message names the
  cure) and merges cannot build on it. The cure is one full replace (`set_cloud_kit` without `merge`), which rewrites both
  sides. A Vault read failure during `vault_strip_d1_kits` skips that project (`vault_error`) and the batch goes on.
- **Importer after the strip.** `vault_import_kits` reads the importer ids from the D1-sealed request-tracking kit and
  skips Vault-held rows, so once that kit is stripped the import refuses (no importer ids). It is only for seeding Vault
  from D1 copies; after a rollback to D1-sealed rows it works again.
- **Rollback.** D1 Time Travel (bookmark taken before the first strip, recorded on RT-0653) and a ciphertext export of
  `cloud_kits` at `kv/admin/backups/rt-db/` restore the D1-sealed rows; the cipher opens only with `OPS_VAULT_KEY`.

## Amendment: Secret-id rotation (RT-0668, 2026-11-22)
- **Roles and lifetimes.** `hub-ai` (secret_id_ttl 90 d, Worker secrets `VAULT_HUB_AI_ROLE_ID/_SECRET_ID`), `hub-kit-writer`
  (no expiry, `VAULT_KIT_WRITER_ROLE_ID/_SECRET_ID`) and `hub-admin` (365 d). `hub-admin` may create, look up and destroy
  secret ids of AppRole roles; its ids live in the request-tracking kit as `VAULT_HUB_ADMIN_ROLE_ID` /
  `VAULT_HUB_ADMIN_SECRET_ID`, read with `openKit`.
- **Where a rotated id lives.** A Worker cannot change its own Worker secrets, so a rotated `hub-ai` / `hub-kit-writer` id
  is written twice, Vault first: into the request-tracking kit as `VAULT_HUB_AI_SECRET_ID` / `VAULT_KIT_WRITER_SECRET_ID`
  (`mergeKitSecrets`, actor `agent:hub-rotation`; the recovery copy, named like the Worker secret), then into D1 table
  `vault_secret_ids` (migration 0100: role, cipher, accessor, created_at, expires_at), sealed with `OPS_VAULT_KEY` under
  associated data `vault-secret-id:<role>`. `secretIdFor` prefers that row over the Worker secret; no row means the Worker
  secret, as before. The D1 write is conditional on the row the current id came from (insert only when there was none,
  update only over the same accessor). The token cache key names the source (`env` or `d1:<accessor>`), the id is
  resolved again at each renewal, and a rotation resets that role's cached token in its isolate; other isolates pick the
  new id at their next login (tokens issued with the old id keep their lease). The role ids never change. A row that
  cannot be read (no table, a cipher that does not open, a D1 error) is a Vault failure for kit reads (VaultError status
  0: `kit_vault_unavailable`, the 60 s cooldown, 503 for Vault-held kits) and is logged as `vault_secret_id_unavailable`.
- **Daily job.** `vault_rotation` in the cron list runs once per Vietnam day (`settings.vault_rotation_day`, claimed first).
  Without Vault, `OPS_VAULT_KEY` or the hub-admin ids it logs `vault_rotation_skipped` and stops. A changing pass (the
  cron job or the tool with `dry_run=false`) first takes a 10-minute lease (`settings.vault_rotation_lease`, taken only
  when free or run out, freed at the end); while another pass holds it the run is skipped as `busy` and the cron job
  gives its day back so a later tick runs it. Then it logs in as hub-admin and looks up the id the hub uses for each role.
  Due: expiry less than 30 days away, or no expiry and created more than 180 days ago. Rotation: create a new id
  (metadata `{by: 'rt-hub', reason}`), log in with it (must succeed; that token is revoked at once), store it (kit mirror
  then D1 row for the hub roles; for hub-admin `mergeKitSecrets` into the request-tracking kit, Vault first), and only
  then destroy the old accessor. hub-admin goes last; its token is revoked (`auth/token/revoke-self`) when the pass ends.
- **Failures.** A failed step keeps the old id in use and D1 unchanged, logs `vault_rotation_failed {role, step, status}`
  and calls the owner on the Discord owner channel at most once a day per role and kind
  (`settings.vault_rotation_alert:<failed|destroy_old>:<role>`); the job never throws. The new id is destroyed again when
  it cannot log in, when the kit mirror did not land (`mirror`), and when the conditional D1 write changes nothing
  (another pass won, `vault_rotation_store_conflict`); after a mirror or D1 failure the kit copy is set back to the id
  the hub still uses. `mergeKitSecrets` can fail after its Vault write landed (D1 index or kit log), so a failed kit
  write (mirror, or hub-admin's own) is read back: the kit as served, else the raw Vault copy. If it holds the new id the
  rotation goes on, noted as `mirror`/`store` in `failed`, logged (`vault_rotation_kit_error_after_write`) and alerted.
  The new id is kept and named by accessor prefix (`vault_rotation_new_id_kept`) only when that cannot be told: the kit
  read back failed, or a D1 write whose answer was lost and whose re-read failed. A failed destroy of the old id (`vault_rotation_destroy_failed`) leaves the new id in use and alerts, since the
  old one stays valid until it expires or is destroyed by hand. An id Vault does not know is reported (`lookup`) and
  rotated only when forced.
- **MCP tool.** `vault_rotation_status {dry_run (default true), force_role}` (owner, iMac or cloud session) returns the
  check; `dry_run=false` rotates what is due, and `force_role` (with `dry_run=false`) rotates that role whatever its expiry
  (first run, tests); `force_role=hub-kit-writer` is refused when the hub has no writer AppRole. Reports, logs and alerts
  carry roles, steps, statuses, days left and accessor prefixes (8 characters), never an id or token.
- **Deploy.** Apply migration 0100 before deploying the Worker that reads `vault_secret_ids`; until then every Vault
  login fails as above (D1-sealed kits fall back to D1, Vault-held kits answer 503).
- **Consequences and recovery.** After the first rotation the Worker secret of that role is destroyed in Vault; the live
  id is in D1 and in the request-tracking kit. A D1 Time Travel restore to before a rotation, a lost `vault_secret_ids`
  row or a changed `OPS_VAULT_KEY` cuts the hub off Vault, and because the request-tracking kit is itself read with
  hub-ai, a dead hub-ai id cannot be healed by the hub (`admin_creds` failure). Recovery by an operator: read
  `kv/projects/request-tracking/kit` on dl-vault (administrator token) for `VAULT_HUB_AI_SECRET_ID` /
  `VAULT_KIT_WRITER_SECRET_ID`, put it back as the Worker secret (`wrangler secret put VAULT_HUB_AI_SECRET_ID`, same for
  the writer), then delete the stale row (`DELETE FROM vault_secret_ids WHERE role = 'hub-ai'`); if the kit copy is not
  valid either, the dl-vault administrator issues a new id first. A Worker secret changed by hand while a row exists has
  no effect until the row is deleted. The kit mirror means a cloud session working on a request-tracking request sees
  the hub-ai and writer ids in its kit, as it already sees the hub-admin ids (the owner's choice). They go no further:
  the hub's capability supply (`capabilityAutoSupply.sourceOf`) never sources or copies a `VAULT_*` name into another
  project's kit, in either name form, as for the hub-only Access tokens.
