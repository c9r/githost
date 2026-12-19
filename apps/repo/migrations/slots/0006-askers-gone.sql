-- What's ready for an agent wakes it, whoever caused it, so a line keeps neither whose 'now' is pending
-- nor whether the agent's maker may have left.
ALTER TABLE slots DROP COLUMN askers;
ALTER TABLE slots DROP COLUMN maker_out;
