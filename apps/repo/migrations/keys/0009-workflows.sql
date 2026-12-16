-- A key given to this repository's workflows: a CI job of a trusted plan may use it, as an agent given it may.
-- A person gives it on purpose, as they give an agent its use; a key nobody gave to workflows reaches no job,
-- whatever a workflow names. One row a key, or none.
CREATE TABLE keys_workflows (
  number INTEGER PRIMARY KEY,
  given_by INTEGER NOT NULL,
  given_at INTEGER NOT NULL,
  until INTEGER
);

-- In the audit log as a key's use, given to the repository's workflows (`who` {kind: workflows, id: r12}).
CREATE TRIGGER audit_keys_workflows_ai AFTER INSERT ON keys_workflows BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'workflows', scope, 'key', scope || '.' || new.number, NULL,
    json_object('givenBy', new.given_by, 'givenAt', new.given_at, 'until', new.until) FROM keys_home;
END;

CREATE TRIGGER audit_keys_workflows_au AFTER UPDATE ON keys_workflows BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'workflows', scope, 'key', scope || '.' || new.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at, 'until', old.until),
    json_object('givenBy', new.given_by, 'givenAt', new.given_at, 'until', new.until) FROM keys_home;
END;

CREATE TRIGGER audit_keys_workflows_ad AFTER DELETE ON keys_workflows BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'workflows', scope, 'key', scope || '.' || old.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at, 'until', old.until), NULL FROM keys_home;
END;
