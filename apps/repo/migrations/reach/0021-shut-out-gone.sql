-- The shut-out list goes (#105, program projects/platform/notebooks/shut-out.md): as on GitHub, an
-- agent reaches its grant's repositories with the role it holds or inherits, and removing its
-- access removes its direct role. Every row left is deleted under one act of its own, with nobody
-- as `by`, so the log says which agents were let back in and why; the shut_out triggers record
-- each row as they did any other removal. The epoch moves, so a role held while one was kept out
-- lapses within its hold. The table itself is dropped by views 0013, after the views aspect's own
-- triggers on it (views 0009): a new Tenant runs this before views 0009 makes them, so the table
-- must still be there then.
INSERT INTO audit_act (id, head, homes)
SELECT 1, json_object('v', 1, 'act', lower(hex(randomblob(16))), 'at', unixepoch('subsec') * 1000,
  'by', NULL, 'admin', json('false'), 'through', NULL,
  'from', json_object('act', NULL, 'why', 'shut-out-removed')), '[]'
WHERE EXISTS (SELECT 1 FROM shut_out);

UPDATE tenant SET epoch = epoch + 1 WHERE EXISTS (SELECT 1 FROM shut_out);

DELETE FROM shut_out;

DROP TRIGGER audit_shut_out_ai;
DROP TRIGGER audit_shut_out_ad;

DELETE FROM audit_act;
