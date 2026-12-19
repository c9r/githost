-- Each subject's reactions counted by content, kept by these triggers as reactions come and go, so a
-- subject's summary reads at most one row per content (issues-sql.ts selectReactionCounts), not
-- every reaction. Filled once here: work bounded by this object's own rows.
CREATE TABLE reaction_counts (
  subject_kind TEXT NOT NULL,
  subject_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (subject_kind, subject_id, content)
) WITHOUT ROWID;
INSERT INTO reaction_counts (subject_kind, subject_id, content, n)
  SELECT subject_kind, subject_id, content, COUNT(*) FROM reactions
  GROUP BY subject_kind, subject_id, content;

CREATE TRIGGER reaction_counts_ai AFTER INSERT ON reactions BEGIN
  INSERT INTO reaction_counts (subject_kind, subject_id, content, n)
    VALUES (new.subject_kind, new.subject_id, new.content, 1)
    ON CONFLICT (subject_kind, subject_id, content) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER reaction_counts_ad AFTER DELETE ON reactions BEGIN
  UPDATE reaction_counts SET n = n - 1
    WHERE subject_kind = old.subject_kind AND subject_id = old.subject_id AND content = old.content;
  DELETE FROM reaction_counts
    WHERE subject_kind = old.subject_kind AND subject_id = old.subject_id AND content = old.content AND n <= 0;
END;
