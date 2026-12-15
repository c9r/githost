-- Labels, for search's label: and no:label and for what a list shows of each entry. A repository's
-- labels are held once each (repo/label, one event per label created, edited, deleted or
-- restored), and an entry holds only their ids: a rename or recolor is one row, however many
-- entries carry it. A deleted label stays, `deleted` set, with every entry it was on, as the
-- Repo keeps it, so a restore is one row again. `name_lc` is the name as search matches it.
CREATE TABLE repo_labels (
  repo_id INTEGER NOT NULL,
  label_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  color TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  PRIMARY KEY (repo_id, label_id)
) WITHOUT ROWID;
CREATE INDEX repo_labels_name ON repo_labels (name_lc, repo_id);

-- An entry's labels: its live ones replaced at each upsert, at most the Repo's 100.
CREATE TABLE review_labels (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  label_id INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number, label_id)
) WITHOUT ROWID;
CREATE INDEX review_labels_label ON review_labels (repo_id, label_id, number);
