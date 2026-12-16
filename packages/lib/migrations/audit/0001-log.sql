-- The audit log (src/audit.ts): who changed who may do what, and the whole of it before and after.
-- An entry is JSON text, written once. Ids only: names are beside it, in audit_names.
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  -- A copy's: the object it was written in, and its seq there. Null for this object's own.
  origin TEXT,
  origin_seq INTEGER,
  -- No act in force leaves this null, so the change that made it fails with it.
  entry TEXT NOT NULL CHECK (json_valid(entry)),
  UNIQUE (origin, origin_seq)
);
CREATE INDEX audit_log_who ON audit_log (
  json_extract(entry, '$.who.kind'), json_extract(entry, '$.who.id'), seq);
CREATE INDEX audit_log_on ON audit_log (
  json_extract(entry, '$.on.kind'), json_extract(entry, '$.on.id'), seq);
CREATE INDEX audit_log_act ON audit_log (json_extract(entry, '$.act'));
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'an audit entry is never changed');
END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN
  SELECT RAISE(ABORT, 'an audit entry is never deleted');
END;

-- The act in force: what every entry made in its transaction begins with. Empty outside one.
CREATE TABLE audit_act (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  head TEXT NOT NULL,
  -- The Tenants a copy of each entry goes to, a JSON list; none in an object that's never purged.
  homes TEXT NOT NULL DEFAULT '[]'
);

-- The copies still to send: for an object whose purge takes its log with it. Each keeps the Tenant it
-- was written for, so a transfer's earlier entries go to the old owner, and its own to both.
CREATE TABLE audit_out (
  seq INTEGER NOT NULL,
  home INTEGER NOT NULL,
  PRIMARY KEY (seq, home)
);

-- Insert here to write an entry. A table that is the access itself does, from its triggers.
-- before and after are JSON text, or null.
CREATE VIEW audit_entry AS
  SELECT NULL AS what, NULL AS who_kind, NULL AS who_id, NULL AS on_kind, NULL AS on_id,
    NULL AS before, NULL AS after WHERE 0;
CREATE TRIGGER audit_entry_ii INSTEAD OF INSERT ON audit_entry BEGIN
  INSERT INTO audit_log (entry) VALUES ((
    SELECT json_set(head,
      '$.what', new.what,
      '$.who', CASE WHEN new.who_kind IS NULL THEN NULL
        ELSE json_object('kind', new.who_kind, 'id', new.who_id) END,
      '$.on', json_object('kind', new.on_kind, 'id', new.on_id),
      '$.before', json(new.before),
      '$.after', json(new.after))
    FROM audit_act WHERE id = 1));
  INSERT INTO audit_out (seq, home)
    SELECT (SELECT MAX(seq) FROM audit_log), h.value FROM audit_act a, json_each(a.homes) h;
END;

-- What each id was called, and when: beside the entries, so a name can go without touching one.
CREATE TABLE audit_names (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  since INTEGER NOT NULL,
  until INTEGER,
  -- Null once it was removed, with when and why, so a name somebody blanked doesn't pass for a
  -- deleted account. An id whose names were removed takes no new one.
  name TEXT,
  gone_at INTEGER,
  gone_why TEXT,
  CHECK ((name IS NULL) = (gone_at IS NOT NULL AND gone_why IS NOT NULL))
);
CREATE INDEX audit_names_id ON audit_names (kind, id, since);
-- Insert here to say what an id is called now. The same name again changes nothing.
CREATE VIEW audit_name AS SELECT NULL AS kind, NULL AS id, NULL AS name, NULL AS at WHERE 0;
CREATE TRIGGER audit_name_ii INSTEAD OF INSERT ON audit_name BEGIN
  UPDATE audit_names SET until = new.at
    WHERE kind = new.kind AND id = CAST(new.id AS TEXT) AND until IS NULL AND name <> new.name;
  INSERT INTO audit_names (kind, id, since, name)
    SELECT new.kind, CAST(new.id AS TEXT), new.at, new.name
    WHERE NOT EXISTS (SELECT 1 FROM audit_names
      WHERE kind = new.kind AND id = CAST(new.id AS TEXT) AND until IS NULL);
END;
