-- A key given to this repository's mirror: githost's own push of the repository to GitHub (mirror/), run by
-- the engine through its key door, may use it. A person gives it on purpose, as they give an agent its use;
-- only this repository's own key, and only while the row stands. One row a key, or none. No `until`: it's
-- given until it's taken away, or the repository changes hands.
CREATE TABLE keys_mirror (
  number INTEGER PRIMARY KEY,
  given_by INTEGER NOT NULL,
  given_at INTEGER NOT NULL
);

-- In the audit log as a key's use, given to the repository's mirror (`who` {kind: mirror, id: r12}).
CREATE TRIGGER audit_keys_mirror_ai AFTER INSERT ON keys_mirror BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'mirror', scope, 'key', scope || '.' || new.number, NULL,
    json_object('givenBy', new.given_by, 'givenAt', new.given_at) FROM keys_home;
END;

CREATE TRIGGER audit_keys_mirror_au AFTER UPDATE ON keys_mirror BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'mirror', scope, 'key', scope || '.' || new.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at),
    json_object('givenBy', new.given_by, 'givenAt', new.given_at) FROM keys_home;
END;

CREATE TRIGGER audit_keys_mirror_ad AFTER DELETE ON keys_mirror BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'mirror', scope, 'key', scope || '.' || old.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at), NULL FROM keys_home;
END;

-- The record of use takes the mirror's uses too, by its repository's id (`who_id`). SQLite can't widen a
-- CHECK in place, so the table is made again, each row at its rowid: a page's cursor names one.
CREATE TABLE keys_used_10 (
  number INTEGER NOT NULL,
  who_kind TEXT NOT NULL CHECK (who_kind IN ('agent', 'job', 'mirror')),
  who_id INTEGER NOT NULL,
  hour INTEGER NOT NULL,
  host TEXT NOT NULL,
  call TEXT NOT NULL,
  sent INTEGER NOT NULL,
  refused INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  why TEXT,
  PRIMARY KEY (number, who_kind, who_id, hour, host, call)
);
INSERT INTO keys_used_10 (rowid, number, who_kind, who_id, hour, host, call, sent, refused, last_at,
    last_sent_at, why)
  SELECT rowid, number, who_kind, who_id, hour, host, call, sent, refused, last_at, last_sent_at, why
  FROM keys_used;
DROP TABLE keys_used;
ALTER TABLE keys_used_10 RENAME TO keys_used;
CREATE INDEX keys_used_recent ON keys_used (number, last_at);
CREATE INDEX keys_used_hour ON keys_used (hour);
