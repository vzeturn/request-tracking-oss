# 0174. Request search: FTS5 keyword index now, vector fusion next

Date: 2026-11-30 · Status: accepted (owner, 30/11: hybrid search for RT, RT-1688; this ADR covers slice 1, the keyword half)

## Context
Search over requests was `LIKE '%text%'` on the title, the description and the five newest comments
(services/requests.ts, RT-0518 A4). It is accent-sensitive ("may in" does not find "máy in"), reads neither the other
descriptive fields nor the solution and result of solved requests, has no relevance order beyond "title hit first", and
scans every row. RT-1688 asks for hybrid search (keywords + meaning), duplicate warnings at intake and a "similar solved
requests" tool for the hub AI, all inside the caller's organisation.

## Decision
1. **Index** (migration 0153): `requests_fts`, an FTS5 virtual table with one row per request (`rowid = requests.id`)
   over code, title, description, business_reason, current_behavior, expected_behavior, steps_to_reproduce,
   acceptance_criteria, solution and result. Tokenizer `unicode61 remove_diacritics 2`, prefix indexes 2 and 3.
2. **Accent folding**: the tokenizer strips Vietnamese tone and vowel marks on both sides (precomposed and decomposed
   text). It does not fold đ/Đ, so the indexed copy stores đ/Đ as d/D and the query builder folds the same way
   (`fold` of services/chatKnowledge.ts, the hub's existing fold). Because the stored copy is folded, excerpts are cut
   from the original request text in the service (`snippetOf`), not with SQL `snippet()`.
3. **Sync by triggers** (insert, update of a text column, delete), not by a service-side reindex: requests are written
   from dozens of services and raw statements, and the whole fold is two `replace()` calls, so SQL can do it and no
   writer can forget it. The back-fill is in the migration; every statement is idempotent, so re-running the file
   rebuilds the index.
4. **Query building** (services/requestSearchQuery.ts, pure): typed text is folded and cut into letter/digit tokens (at
   most 12), each sent as a quoted FTS5 string inside one bound parameter. Quotes, AND/OR/NOT/NEAR, column filters, `^`
   and `*` typed by a person are separators or ordinary words, never syntax. Every word must match; the last word
   matches as a prefix while the text still ends inside a word.
5. **Service** (services/requestSearch.ts): `searchRequests(ctx, query, opts) -> hits (id, code, title, status,
   project_id, snippet, score)`. Ranking is separate from fetching: a `Ranker` returns `{id, score}` best first,
   `fuseRanks` merges several rankers by reciprocal rank fusion (k = 60), `fetchHits` loads the rows. Today the only
   ranker is `rankByKeywords` (bm25, weights code 10, title 8, description 3, solution/result 2, others 1).
6. **Visibility**: the list's rule, `scopedOrg(ctx)` on `projects.org`, applied in the ranker (so the limit counts
   visible rows) and again in `fetchHits` whatever the ranker returned. A ranker over another store (Vectorize) can
   therefore never widen what a partner sees. Tested: a partner of one organisation never gets a request of another,
   by words, by code, by project filter, or through a ranker that leaks an id.
7. **Entry points**: the list filter `q`/`terms` (web list, command palette "Tìm: …", MCP `list_requests`) answers
   its title/description part from the index and keeps its order (title or code hit first, then newest change), its
   paging cursor, the id-prefix match and the LIKE over the newest comments. New `GET /api/search?q=&project=&status=&limit=`
   returns bm25-ranked hits.
8. **Fallback**: a word without a searchable token keeps its LIKE clause; when the index is missing or FTS5 refuses an
   expression, the query runs once more on the LIKE path and logs `request_search_fts_unavailable`.

## Consequences
- `wrangler d1 export` refuses a database that has a virtual table (Cloudflare D1 import/export limits). The index is
  derived data, so the export drops it and rebuilds it: `scripts/backup-drill.mjs` does both around its export, and
  `node scripts/search-index.mjs drop|rebuild|status` does it for a manual export or after a restore (docs/RECOVERY.md).
  Time Travel is unaffected. A database restored from a dump has no index until `rebuild` runs (search works on LIKE
  meanwhile), because the dump's `d1_migrations` already lists 0153.
- The list search matches whole words (and a prefix of the last one) instead of any substring: "oá đơ" no longer finds
  "hoá đơn". Comments are still matched by LIKE (accent-sensitive); indexing comments, project lessons and project
  knowledge is a later slice.
- Every insert and every text update of a request writes the index too (one small row).

## Planned (next slices of RT-1688)
- Vector ranker: embeddings by Workers AI stored in Vectorize (metadata: project and organisation), added as a second
  `Ranker` and fused with bm25 by `fuseRanks`; monthly embedding cost recorded with the AI usage.
- Duplicate warning at intake (`mode: 'any'`, `exclude_id`) and a hub AI tool "similar solved requests" on the same port.
- FTS indexes for project lessons and project knowledge; live hits in the command palette.
