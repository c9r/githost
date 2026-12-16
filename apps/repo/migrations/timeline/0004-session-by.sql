-- Who stopped or retired an agent, beside the session moment that ended it (src/tenant/timeline/):
-- the account id its Account's stop held when the session ended. Null for every other moment, and
-- for an end nobody asked for.
ALTER TABLE timeline_session ADD COLUMN by_id INTEGER;
