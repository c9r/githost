-- What an agent's live session is on, as its owner's list shows it: Session.goalKey (`owner/name#12`
-- or `owner/name:path`), null when it has no goal or no live session.
ALTER TABLE SessionListed ADD COLUMN goal TEXT;
