-- Files githost committed itself and put in the index at once (read-your-writes), before the record
-- pass reads the commit: what each row was before (null: no row), so the pass's diff tells whom the
-- change names as if the row had waited for it. Cleared as the pass applies each path.
CREATE TABLE record_noted (
  path TEXT PRIMARY KEY,
  was TEXT
);
