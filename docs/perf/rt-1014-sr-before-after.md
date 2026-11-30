# RT-1014: before/after on the SR demo agent (2026-11-25)

Where: dl-agent "SR" 1.3.45 (tenant dl-bench, site test-pc), copies of SEA_FO / SEA_POS / SEA_BO.
How: signed `sql.install` bundles with `dry_run: true` (everything rolled back), measured inside SQL Server per call
(`sys.dm_exec_requests`: logical reads, CPU ms, elapsed ms). N=20 recorded runs after 2 warm-up runs, old and new
interleaved. Each cell is **avg / p95**. Only numbers leave the machine (RAISERROR with counters); no row value.
Rows on SR: Folio 71,670; INVTrn 828,407; ItemDef 11,579; pda open rows 34,360.
Scripts and signed bundles: scratchpad of the session (gen.py); regenerate with `gen.py run <dir>`.

## RT-0755 vs RT-0771 — srCI_PortalSearchByConfirm (SEA_FO)
old = before RT-0755 (SeaCheckin 7b231f36), v755 = RT-0755 (d2b1cdf2), new = RT-0771 (51e44f45). No index on Folio.ConfirmNum / ExternalConfirmNumber.

| case | variant | logical reads | CPU ms | elapsed ms |
|---|---|---|---|---|
| confirm no. | old | 36,407 / 36,438 | 164 / 172 | 163.3 / 175.1 |
| | v755 | 27,339 / 27,353 | 57 / 60 | 58.9 / 65.0 |
| | new | 9,280 / 9,305 | 36 / 39 | 36.4 / 47.8 |
| folio no. | old | 36,410 / 36,453 | 177 / 185 | 177.8 / 192.0 |
| | v755 | 27,338 / 27,362 | 61 / 64 | 60.8 / 69.7 |
| | new | 9,273 / 9,297 | 39 / 41 | 38.7 / 47.4 |
| no match | old | 36,401 / 36,430 | 170 / 176 | 170.9 / 177.2 |
| | v755 | 27,317 / 27,348 | 58 / 60 | 58.2 / 63.8 |
| | new | 9,252 / 9,289 | 37 / 38 | 37.5 / 47.8 |

Settled: RT-0755 cut reads by 25% and CPU about 3x; RT-0771 cut reads a further 3x (4x vs old) and CPU 1.6x more.
Both claims hold; the RT-0771 figure is the better one. Same rows: old vs new identical (rows and checksums) for confirm, folio and no-match.
Not measured: external reference and phone cases (no such value in the SR data).

## RT-0756 — membership availability probe (SEA_FO)
Current query only (the earlier query text is not kept): 5,335 / 5,337 reads, CPU 9 / 11 ms, elapsed 8.2 / 16.0 ms.
No before figure.

## RT-0758 — e-invoice pending selection (SEA_POS; 189,595 eligible rows)
m0 = previous behaviour (default mode), m1-m3 = new modes.

| mode | logical reads | CPU ms | elapsed ms |
|---|---|---|---|
| m0 | 146,086 / 146,089 | 508 / 524 | 509.0 / 530.5 |
| m1 | 79,250 / 79,252 | 61 / 64 | 61.6 / 73.9 |
| m2 | 15,342 / 15,345 | 64 / 65 | 64.1 / 77.7 |
| m3 | 24,280 / 24,282 | 131 / 137 | 132.8 / 145.9 |

Same set: the IDs of m0 and of m1 + m2 differ in neither direction (0 and 0); row counts 5,344 vs 5,349 (duplicate IDs between modes, not extra IDs).
SEA_FO variant: **not measured** — seeding the test backlog exceeded the agent query timeout in three attempts (chunk 500, 100, backlog 1,000).

## RT-0759 — pda-sync open-check capture (SEA_POS, 9 tables, 34,360 open rows)
full: 984 / 984 reads, CPU 18 / 19, 16.4 / 24.2 ms. signature: 984 / 984 reads, CPU 43 / 44, 44.6 / 48.2 ms.
At SR's data size the signature pass is not cheaper than the full checksum (same reads, more CPU); the saving
the change targets is on large POS databases and was not shown here.

## RT-0763 — inventory procedures (SEA_BO, INVTrn 828,407 rows)

| case | old | new |
|---|---|---|
| ListItems (11,518 rows) | 45,626 reads, CPU 3,444, 3,444.8 / 3,551.0 ms | 45,867 reads, CPU 1,813, 1,813.8 / 2,025.9 ms |
| Checkpoint, one item | 42,344 reads, CPU 574, 575.4 / 687.3 ms | 24,664 reads, CPU 102, 103.1 / 111.2 ms |
| Checkpoint, all | exceeds the agent query timeout | 38,334 / 38,432 reads, CPU 2,315 / 2,517, 2,314.5 / 2,525.7 ms |
| CheckByUser, one RVC (983 rows) | 17,566 reads, CPU 571, 571.9 / 600.4 ms | 18,816 reads, CPU 271, 271.3 / 279.8 ms |
| CheckByUser, all RVC | exceeds the agent query timeout | exceeds the agent query timeout |

Same rows: ListItems and CheckByUser(one RVC) have the same keys on both sides (0 only-old, 0 only-new) and 0 differing columns
(compared as bytes, column by column). The first "same" flag (BINARY_CHECKSUM) said 0 and was a flaw of that check.

## RT-0770 — Channel Link folio lookups (SEA_FO)
**Not measured**: no booking with a booker or external reference on SR (found = 0). Key types are nvarchar, no index on Booker.

## RT-0760 and RT-0762 — not SQL on SR
- RT-0760 (PMS cloud agent channel): its own report has statement counts only (read 2 -> 0/1, write 5 -> 3 ctl transactions); no ms figure exists because the flags are set on acme-pms-cloudtest only.
- RT-0762 (ShiftWork load): 200-item batch p95 14.6 s against the 5 s threshold per its report; needs a shared-cpu-2x machine, so a cost decision. See the RT opened for it.
