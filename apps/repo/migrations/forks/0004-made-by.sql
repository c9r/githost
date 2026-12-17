-- Who made each fork (forks.md): the account that asked, an agent or a person. A private fork is listed to its
-- owner and to its maker, so an agent sees the fork it made, which its person owns, and no other of its person's.
ALTER TABLE forks ADD COLUMN made_by INTEGER;
