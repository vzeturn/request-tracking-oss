# Recovery: D1 `rt-db` (RPO / RTO and restore drill)

All hub state (requests, events, comments, tasks, work logs, invoices, sessions, passes) lives in the D1 database
`rt-db`. Attachments live in R2 `rt-attachments` and are not covered here (R2 objects are write-once; a lost object is
re-uploaded by its owner).

## Objectives

| | Target | Basis |
| --- | --- | --- |
| RPO (data we may lose) | ≤ 1 minute | D1 Time Travel keeps a point-in-time history (30 days on Workers Paid, 7 on Free); any minute in that window can be restored. |
| RTO, in-place restore | ≤ 15 minutes | Drill: the restore itself took 3 s; the rest is finding the bookmark and checking counts. |
| RTO, restore into a new database (D1 lost or account incident) | ≤ 30 minutes | Drill: export 5.4 s + ordered import 4.5 s for 5.9 MB / 9 410 rows; then rebind `database_id` in `wrangler.jsonc` and `pnpm deploy`. |

Older than the Time Travel window there is no backup: take a `wrangler d1 export` before any risky migration and keep
it outside the repo (it holds personal data).

## Procedure A: undo a bad write or migration (in place)

1. Find the bookmark just before the incident: `wrangler d1 time-travel info rt-db --timestamp=<ISO time before it>`.
2. Note the current bookmark too (`wrangler d1 time-travel info rt-db`) so the restore can itself be undone.
3. Restore: `wrangler d1 time-travel restore rt-db --bookmark=<bookmark>` (asks for confirmation; it prints the bookmark
   to undo with).
4. Check: row counts of `requests`, `events`, `tasks`, `comments`; open the web app; `GET /healthz`.
5. Writes made after the bookmark are gone: list them from the incident window (Workers logs, Discord) and redo by hand.

## Procedure B: restore into a new database

1. Export (read-only on the source, but it blocks every other request to `rt-db` while it runs, RT-1210):
   `wrangler d1 export rt-db --remote --output=rt-db.sql`
   (or export from a Time Travel copy when the source is damaged).
2. Rewrite the dump so it imports: `python3 -I scripts/d1-dump-ordered.py rt-db.sql rt-db-ordered.sql`.
   The raw export does not import into a fresh database: `wrangler d1 execute --file` runs it in batches, so the
   export's `PRAGMA defer_foreign_keys` does not cover the whole import, and rows that point at later rows of their own
   table (`requests.waiting_blocked_by`, `merged_into`) fail with `FOREIGN KEY constraint failed`. The script writes
   parents first and sets self-references last.
3. `wrangler d1 create rt-db-restore`, then `wrangler d1 execute rt-db-restore --remote --file=rt-db-ordered.sql`.
4. Compare row counts with the source; point `d1_databases[0].database_id` in the deployment overlay (docs/DEPLOY-CONFIG.md) at the new database and
   deploy. The dump carries the `d1_migrations` table, so `pnpm db:migrate` against the new database applies only
   migrations newer than the dump. Delete the dump files afterwards.

### The request search index and exports (RT-1688, ADR 0174)

`wrangler d1 export` refuses a database that has a virtual table, and `requests_fts` (migration 0153) is one. It is
derived data: drop it before a manual export and rebuild it afterwards (the hub searches on its LIKE path meanwhile).

1. `node scripts/search-index.mjs drop`, then the export of step 1 above.
2. `node scripts/search-index.mjs rebuild` as soon as the export has finished.
3. A database restored from a dump has no index (the dump's `d1_migrations` already lists 0153):
   `node scripts/search-index.mjs rebuild --database <name>` after the import. `status` tells whether it is there.

The weekly drill does the drop and the rebuild itself and reports `search_index`.

## Weekly drill (RT-1169)

`node scripts/backup-drill.mjs [--target <name>] [--report f.json] [--open-rt]` (needs `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID`) reads `scripts/backup-drill.targets.json` and, per D1 target: counts tables and rows, exports,
rewrites the dump (`d1-dump-ordered.py`), imports into a temporary database, compares table list, schema digest and row
counts (the restored count must lie between the live counts taken before and after the export), prints RTO (whole drill)
and RPO, then deletes the temporary database and the dump files even on failure. A failed target exits 1; with
`--open-rt` it opens an urgent bug on the hub (`RT_MCP_URL`, `RT_MCP_TOKEN`, optional `CF_ACCESS_CLIENT_ID/SECRET`).

- Gotcha: D1 refuses a statement over 100 KB (`SQLITE_TOOBIG`). The drill's first run found a 134 KB `settings` row; the
  ordered dump now moves the largest non-key text/blob values of an over-80 KB statement out (inserted empty, appended in 20 KB `UPDATE` chunks). A moved column with a CHECK/UNIQUE that rejects an empty value, or a key column over the limit, still fails loudly at import.
- A killed drill cannot clean up after itself; the next run first deletes any `drill-*` database it finds.
- Gotcha (RT-1210): a running export blocks every other request to the database (Cloudflare D1 known limitation). The
  drills of 2026-11-25 ran at 20:24-20:45 GMT+7 and the hub answered 500 "Currently processing a long-running export"
  on /api/today, /mcp/cloud and /mcp/dispatch (Sentry REQUEST-TRACKING-4/5/7/8). D1 has no copy or Time Travel fork to
  export from instead (Time Travel restores in place), so the drill refuses to run outside 02:00-05:00 GMT+7
  (19:00-22:00 UTC, exit 2; `--any-time` overrides), and the hub retries statements refused by an export with backoff
  (`src/d1Retry.ts`, ~8-12 s, about what the ~9 s export of the 34 MB `rt-db` takes). A read whose connection was
  lost is retried too; a write never is (it may have committed).
- Gotcha: D1 allows only a handful of `UNION ALL` terms; count with scalar subqueries (40 per statement).
- Gotcha: Cloudflare rate-limits the D1 management API (code 971, "Retry-After" ~5 min) after many create/delete calls; run
  the drill once per routine, not in a loop.
- SQL Server targets (`kind: "mssql"`, `scripts/backup-drill-mssql.mjs`, 2026-11-27): full backup of a `CT_*` database on the Fly cloud-test
  SQL Server (`sea-pms-ct-sql`, via `fly proxy` to `sea-pms-ct-proxy`), `RESTORE VERIFYONLY`, restore under a temporary name on the same
  instance, `DBCC CHECKDB`, compare tables, row counts, columns and module hashes, drop the temporary database. Needs
  `CLOUD_TEST_SQL_USER`, `CLOUD_TEST_SQL_PASSWORD`, `FLY_API_TOKEN_SEA_PMS_CT_PROXY` (kit sea-pms) and docker (sqlcmd runs in the mssql image;
  nothing installed). Only `CT_*` names are accepted. Gotchas: the instance is Express (no `COMPRESSION`); the server has no shell, so the
  `.bak` (fixed name `CT_RT1169_<target>.bak` in /var/opt/mssql/data, overwritten each run) stays on the volume; no log backups run there, so
  RPO = one drill interval (7 days weekly). Cloud-test data is schema-only plus reference rows, no guest data.
  From a cloud session (remote Docker host, `DOCKER_HOST=tcp://...`) sqlcmd runs with host networking on `rt-docker-host` and reaches
  `sea-pms-ct-proxy.flycast:1433` over the Fly private network of org `app-151` directly; `fly proxy` is used only with local Docker.
- Gotcha (mssql): the cloud-test instance is cleaned up between RTs, so a `CT_*` target can vanish ("Cannot open database", RT-1572). Before a drill list `sys.databases`; the targets are `pms-ct-fo` = `CT_1233_MM_PMS` and `pms-ct-pms` = `CT_1218_PMS` (2026-11-28); if one is gone, retarget to any `CT_*` with data and add a row here.
- Postgres targets (`kind: "pg"`, `scripts/backup-drill-pg.mjs`, 2026-11-28): PMS cloud-test, Check-in, Membership, EINV. One throwaway
  container on the scratch Docker host (`rt-docker-host`, docs/DOCKER_HOST.md; the script refuses a local daemon) does the whole drill:
  snapshot of the source (exact `count(*)` per table + schema shape: columns, constraints, indexes, views, sequences, functions,
  triggers, policies, RLS flags, enums, extensions), `pg_dump -Fc --lock-wait-timeout=60s` (a fresh full backup), `pg_dumpall
  --roles-only --no-role-passwords`, a private Postgres of the source's major version inside the container (`postgres:<major>`, unix
  socket only), `pg_restore -j 2` with owners and grants, a second snapshot of the source and one of the restored copy. The
  container is removed (`--rm`, then `docker rm -f`, checked), so production data never leaves Fly and nothing is kept; a drill
  container older than 3 h left by a killed run is removed first. Source: a read-only role `rt_drill_ro` (BYPASSRLS,
  `default_transaction_read_only`) in `PMS_DB_READONLY_URL`, `CHECKIN_DB_READONLY_URL`, `MEMBERSHIP_DB_READONLY_URL`,
  `EINV_DB_READONLY_URL` (kit request-tracking, RT-1231), passed to docker by name (`-e SRC`), never on a command line, redacted from
  errors. RPO: the drill's own dump is minutes old; production RPO = age of the newest Fly volume snapshot of the DB app (daily,
  kept 5 days), read with `fly volumes snapshots list` (`FLY_ORG_TOKEN`) and reported as `platform_backup`.
- Gotcha (pg): `pg_dumpall` ignores the database of the connection string and connects to `template1`/`postgres`, which pg_hba of
  the cloud-test cluster refuses for the drill role: pass `-l <database>`.
- Gotcha (pg): the restored server re-deparses CHECK and partial-index expressions (`ANY ((ARRAY['a'::varchar])::text[])` comes
  back as `ANY (ARRAY[('a'::varchar)::text])`): the shape compare drops text casts, parentheses and spaces before hashing, and a
  real difference is listed line by line in `schema_diff`.
- Not yet drilled (`pending`, reported as skipped, never as passed): PadOrder. Fly Managed Postgres, 8 GB, and every table has
  FORCE RLS while MPG gives no superuser, so `rt_drill_ro` cannot get BYPASSRLS and a dump would be empty. Path: `fly mpg restore
  --pitr-time` into a temporary MPG cluster (billed while it lives), compare, delete the cluster.
- Schedule (2026-11-28): the hub cron `backup_drill` (`src/services/backupDrillWeekly.ts`) files one approved request on
  request-tracking per ISO week in the first 02:00-05:00 GMT+7 tick (Monday, or the next day when the hub missed it). The cloud
  session that takes it starts the Docker host, loads the keys by name and runs `node scripts/backup-drill.mjs --report drill.json
  --open-rt`; outside the window it runs the non-D1 targets with `--target` and waits (`set_waiting scheduled`) for 02:00 for
  `hub-d1`. A failed target opens an urgent request (`--open-rt`, or `create_request` without `RT_MCP_TOKEN`); a drill still not
  delivered 48 h after it was filed makes the cron file one urgent request "Quá hạn kiểm khôi phục dữ liệu". Pause: setting
  `backup_drill_paused` = `1` or the autonomy pause.

## Nhật ký thực thi

| Ngày | Ai | Việc | Kết quả |
| --- | --- | --- | --- |
| 2026-11-20 | AI cloud (RT-0367 E2) | Drill on a copy, production untouched: exported `rt-db` (5.4 s, 5.9 MB), imported into a new `rt-db-drill` (raw export failed on foreign keys; ordered dump: 9 513 statements, 4.5 s). Row counts matched production (requests 359, events 4 561, comments 889, tasks 1 061). Deleted 500 events on the copy, restored it with Time Travel to the bookmark before the delete (3.2 s), events back to 4 561. Drill database and dumps deleted. | Passed. RPO ≤ 1 min, RTO in place ≤ 15 min, into a new database ≤ 30 min. |
| 2026-11-25 | AI cloud (RT-1169) | First weekly drill, `node scripts/backup-drill.mjs --target hub-d1`: rt-db 33.6 MB, 118 tables, 72 162 rows exported (8.9 s), restored into a temporary D1 (import 11.2 s), table list, schema digest and every table's row count matched; temporary database deleted. First attempts failed on a 134 KB `settings` row (SQLITE_TOOBIG), fixed by chunking. | Passed. RTO 318 s wall clock, of which ~260 s waited on Cloudflare's rate limit (net ≈ 58 s); RPO ≤ 1 min (Time Travel). |
| 2026-11-25 | AI cloud (RT-1169) | Second drill after review fixes (rowid kept, statement-size split incl. blobs, stale-DB sweep, timeouts): 118 tables, 72 183 rows, export 9.4 s, import 9.9 s, schema and counts matched, temporary database deleted. | Passed. RTO 50.6 s, RPO ≤ 1 min. |
| 2026-11-27 | AI iMac (RT-1169) | First SQL Server drill on the cloud-test instance: `CT_COMPAT_FO` (545 tables, 11.66 M rows, 9 482 objects) and `CT_COMPAT_PMS` (43 tables, 117 rows, 838 objects). Backup 3.3 s / 2.1 s, restore 8.4 s / 2.8 s, CHECKDB clean, tables, counts and schema matched, temporary databases dropped (verified none left). | Passed. RTO 27.2 s / 19.9 s (incl. snapshots), RPO = age of last full backup (weekly cadence = 7 days; no log backups). |
| 2026-11-27 | AI iMac (RT-1169) | First Postgres drill, `--target pms-cloudtest-pg` (`ctl`, PG 16, on `rt-docker-host`): 34 tables, 2 838 rows, 692 schema objects; dump 283 KB in 43.9 s, restore 0.3 s; tables, counts and schema matched; container removed. First runs found three adapter bugs (char concat in the snapshot SQL, `pg_dumpall` on `template1`, re-deparsed CHECK text), fixed before this run. | Passed. RTO 68.2 s, RPO dump 56 s; Fly volume snapshot 7 h old (5 kept). |
| 2026-11-28 | AI iMac (RT-1169) | Production Postgres drills on `rt-docker-host`, read-only source, restore into a throwaway container: Check-in `app_arrival` (PG 18, 1 109 tables, 31 973 rows, 17 828 objects, dump 6.3 MB), Membership `app_membership` (PG 18, 151 tables, 131 263 rows, 3 983 objects, 7.6 MB), EINV `app_einvoice` (PG 18, 52 tables, 132 114 rows, 1 265 objects, 19 MB). Tables, row counts and schema matched; no `rt-drill-pg-*` container left. | Passed. RTO 316.9 s / 89.5 s / 99.0 s (dump 268.5 s / 61.8 s / 62.5 s, restore 4.8 s / 3.0 s / 9.6 s); RPO dump 303 s / 77 s / 86 s; Fly volume snapshots 5 h / 3 h / 13 h old (daily, 5 days kept). |
| 2026-11-28 | AI iMac (RT-1169) | SQL Server drill from the remote Docker host (the path a cloud session takes): `CT_COMPAT_PMS` via `sea-pms-ct-proxy.flycast` (401 tables, 7 322 rows, 6 414 objects), CHECKDB clean, matched, temporary database dropped. | Passed. RTO 236.6 s (incl. sqlcmd image pull and server wake), RPO = one drill interval. |
| 2026-11-28 | AI iMac (RT-1572) | Weekly drill W48: `CT_COMPAT_FO` and `CT_COMPAT_PMS` no longer exist on the cloud-test instance (cleaned up), so targets `pms-ct-fo` / `pms-ct-pms` failed with "Cannot open database". Retargeted to `CT_1233_MM_PMS` (412 tables, 7 358 rows) and `CT_1218_PMS` (1 table); both restored, CHECKDB clean, temporary databases dropped. | Passed. RTO 53.5 s / 37.4 s. |
