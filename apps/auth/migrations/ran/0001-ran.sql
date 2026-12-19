-- What the session's newest answer really ran on, which can differ from what it was started on
-- (Session.model and effort). ranModel is null until its runner says; with it there, a null ranEffort
-- means that model has no effort setting.
ALTER TABLE Session ADD COLUMN ranModel TEXT;
ALTER TABLE Session ADD COLUMN ranEffort TEXT;
