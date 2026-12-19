-- A name can be on two rows: the directory here keeps logins for display only, and from before it
-- recorded who retired it can hold a retired agent beside the one that took its name after it.
DROP INDEX agent_listing_login;
CREATE INDEX agent_listing_login ON agent_listing (login COLLATE NOCASE);
