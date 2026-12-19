-- Org owners, version 1 (an aspect of its own, beside reach, whose `members` it watches): whether the
-- directory's copy of this organization's owners (its org_owners) is as `members` has them. `changed`
-- goes up with every change to an owner's row, and `told` is what it was at the last telling. `at`: that
-- telling's time, which the directory orders them by. It starts untold, so an organization made before
-- this tells its owners the next time it wakes. Dropping `members` drops these triggers with it, and
-- the directory would hear of no change again: a migration that rebuilds that table makes them again.
CREATE TABLE owners_told (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  changed INTEGER NOT NULL,
  told INTEGER NOT NULL,
  at INTEGER NOT NULL
) STRICT;
INSERT INTO owners_told (one, changed, told, at) VALUES (1, 1, 0, 0);

CREATE TRIGGER owners_told_ai AFTER INSERT ON members WHEN new.role = 'owner' BEGIN
  UPDATE owners_told SET changed = changed + 1;
END;
CREATE TRIGGER owners_told_ad AFTER DELETE ON members WHEN old.role = 'owner' BEGIN
  UPDATE owners_told SET changed = changed + 1;
END;
CREATE TRIGGER owners_told_au AFTER UPDATE OF role ON members
WHEN old.role <> new.role AND 'owner' IN (old.role, new.role) BEGIN
  UPDATE owners_told SET changed = changed + 1;
END;
