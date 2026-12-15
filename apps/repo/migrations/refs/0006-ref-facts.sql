-- The refs aspect, version 6: what the Tenant's listing shows of the refs (repo/facts), kept by
-- triggers in one row, so every push reads one row and never counts refs or scans the log.
-- `refs` counts refs but review refs (refs/reviews/*, which every revision of every pull keeps);
-- `last_push_ref` and `last_push_agent` are the latest push to a ref that isn't one.
CREATE TABLE ref_facts (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  refs INTEGER NOT NULL,
  last_push_ref TEXT,
  last_push_agent INTEGER
);
INSERT INTO ref_facts (one, refs, last_push_ref, last_push_agent)
  SELECT 1, (SELECT count(*) FROM refs WHERE substr(name, 1, 13) <> 'refs/reviews/'),
    l.ref, l.agent_id
  FROM (SELECT 1) LEFT JOIN (
    SELECT ref, agent_id FROM ref_log
    WHERE reason = 'push' AND substr(ref, 1, 13) <> 'refs/reviews/' ORDER BY seq DESC LIMIT 1
  ) l;
CREATE TRIGGER ref_facts_ai AFTER INSERT ON refs WHEN substr(new.name, 1, 13) <> 'refs/reviews/' BEGIN
  UPDATE ref_facts SET refs = refs + 1 WHERE one = 1;
END;
CREATE TRIGGER ref_facts_ad AFTER DELETE ON refs WHEN substr(old.name, 1, 13) <> 'refs/reviews/' BEGIN
  UPDATE ref_facts SET refs = refs - 1 WHERE one = 1;
END;
CREATE TRIGGER ref_facts_push AFTER INSERT ON ref_log
  WHEN new.reason = 'push' AND substr(new.ref, 1, 13) <> 'refs/reviews/' BEGIN
  UPDATE ref_facts SET last_push_ref = new.ref, last_push_agent = new.agent_id WHERE one = 1;
END;
