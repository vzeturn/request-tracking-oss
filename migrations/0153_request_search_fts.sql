-- RT-1688 slice 1 (ADR 0174): keyword search over requests with SQLite FTS5.
-- requests_fts is a DERIVED index: one row per request (rowid = requests.id) holding its code and descriptive text.
-- Accent folding: the tokenizer (unicode61 remove_diacritics 2) strips Vietnamese tone and vowel marks at index and at
-- query time, so "may in" finds "máy in" and "Máy in". It does not fold đ/Đ (a letter of its own, no combining mark), so
-- the stored copy replaces đ/Đ by d/D here and the query side does the same (src/services/requestSearchQuery.ts).
-- Sync: three triggers on requests, because requests are written from many services; the fold is plain SQL, so no
-- service-side reindex is needed. The update trigger fires only for statements that set a text column.
-- Additive only: a new virtual table, its triggers and a back-fill. Nothing in requests changes. Every statement is
-- idempotent, so re-running this file rebuilds a dropped index (scripts/search-index.mjs rebuild).
-- D1 (SQLite) has no lock_timeout; the back-fill is one INSERT ... SELECT over a few thousand short rows.
-- backup: none needed. The DELETE statements below live inside triggers and only remove rows of the derived index
--   requests_fts; no request data is deleted, and the index is rebuilt from requests by re-running this file.
-- Operations note: `wrangler d1 export` refuses a database that has a virtual table. scripts/backup-drill.mjs drops this
--   index before its export and rebuilds it afterwards; a manual export does the same (docs/RECOVERY.md).
CREATE VIRTUAL TABLE IF NOT EXISTS requests_fts USING fts5(
  code, title, description, business_reason, current_behavior, expected_behavior, steps_to_reproduce, acceptance_criteria, solution, result,
  tokenize = "unicode61 remove_diacritics 2",
  prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS requests_fts_ai
AFTER INSERT ON requests
BEGIN
  INSERT INTO requests_fts (rowid, code, title, description, business_reason, current_behavior, expected_behavior, steps_to_reproduce, acceptance_criteria, solution, result)
  VALUES (NEW.id, 'RT-' || printf('%04d', NEW.id),
    replace(replace(NEW.title, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.description, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.business_reason, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.current_behavior, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.expected_behavior, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.steps_to_reproduce, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.acceptance_criteria, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.solution, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.result, 'đ', 'd'), 'Đ', 'D'));
END;

CREATE TRIGGER IF NOT EXISTS requests_fts_au
AFTER UPDATE OF title, description, business_reason, current_behavior, expected_behavior, steps_to_reproduce, acceptance_criteria, solution, result ON requests
BEGIN
  DELETE FROM requests_fts WHERE rowid = OLD.id;
  INSERT INTO requests_fts (rowid, code, title, description, business_reason, current_behavior, expected_behavior, steps_to_reproduce, acceptance_criteria, solution, result)
  VALUES (NEW.id, 'RT-' || printf('%04d', NEW.id),
    replace(replace(NEW.title, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.description, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.business_reason, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.current_behavior, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.expected_behavior, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.steps_to_reproduce, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.acceptance_criteria, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.solution, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(NEW.result, 'đ', 'd'), 'Đ', 'D'));
END;

CREATE TRIGGER IF NOT EXISTS requests_fts_ad
AFTER DELETE ON requests
BEGIN
  DELETE FROM requests_fts WHERE rowid = OLD.id;
END;

-- Back-fill: every request that has no index row yet (all of them on the first run).
INSERT INTO requests_fts (rowid, code, title, description, business_reason, current_behavior, expected_behavior, steps_to_reproduce, acceptance_criteria, solution, result)
SELECT id, 'RT-' || printf('%04d', id),
    replace(replace(title, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(description, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(business_reason, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(current_behavior, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(expected_behavior, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(steps_to_reproduce, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(acceptance_criteria, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(solution, 'đ', 'd'), 'Đ', 'D'),
    replace(replace(result, 'đ', 'd'), 'Đ', 'D')
  FROM requests WHERE id NOT IN (SELECT rowid FROM requests_fts);
