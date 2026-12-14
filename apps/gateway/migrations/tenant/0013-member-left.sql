-- Tenant aspect "tenant" v13: the seq of each login's latest removal from the org, kept apart from
-- its membership. A re-add overwrote the removal's NULL row, so a team membership from before the
-- removal, delivered late (queues deliver in any order), found no removal newer than itself and
-- came back: a member who left and rejoined regained the team's repository grants. A removal
-- delivered after a newer re-add still raises left_seq. Rows from before: a NULL row's seq.
ALTER TABLE org_members ADD COLUMN left_seq INTEGER NOT NULL DEFAULT 0;
UPDATE org_members SET left_seq = seq WHERE role IS NULL;
