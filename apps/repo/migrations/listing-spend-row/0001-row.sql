-- What the owner's agents spent, as one row an agent (MECHANISMS.md "Home", read 2): its listing row
-- keeps the last nine UTC days of what it and everyone below it spent, by quarter hour, and their sum.
-- The days end with spend_through; the spend step rolls a row forward as it adds to it, and rolls those
-- it didn't add to once the day has turned. A row is read and written as one however many numbers it
-- holds, where a row a day was nine.
--
-- spend_quarters is the last column, so a read of any other column leaves its pages alone.
ALTER TABLE agent_listing ADD COLUMN spend_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_listing ADD COLUMN spend_through INTEGER;
ALTER TABLE agent_listing ADD COLUMN spend_quarters TEXT;

-- The leads: those at a depth that spent most over the nine days. A query repeats the condition and
-- length(path) as written here, or SQLite doesn't use it.
CREATE INDEX agent_listing_spend_lead ON agent_listing (length(path), spend_total) WHERE spend_total > 0;
-- Those still to roll forward once the day has turned.
CREATE INDEX agent_listing_spend_through ON agent_listing (spend_through) WHERE spend_total > 0;

-- The owner's whole team, the same way, beside its money.
ALTER TABLE agent_spend_total ADD COLUMN through INTEGER;
ALTER TABLE agent_spend_total ADD COLUMN quarters TEXT;
