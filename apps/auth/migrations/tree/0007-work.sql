-- A retirement's work hand-back, after its repositories: the issues and pull requests it's involved
-- in (its Inbox's open work, past workAfter) go to its creator, one Repo visit per repository.
-- workPending is 1 while it runs (retirePhase's CHECK can't take a third phase); workHanded counts
-- what moved.
ALTER TABLE TreeState ADD COLUMN workPending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE TreeState ADD COLUMN workAfter TEXT;
ALTER TABLE TreeState ADD COLUMN workHanded INTEGER NOT NULL DEFAULT 0;
