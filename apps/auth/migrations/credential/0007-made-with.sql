-- What whoever made a personal token presented: 'signed-in', 'token' (or a session a token opened),
-- 'session' (an agent's) or 'connector'. So a person deciding whether a token belongs can tell one
-- made with a token from one its maker signed in to make. Null where madeBy is, and for a token from
-- before this column.
ALTER TABLE Token ADD COLUMN madeWith TEXT;
