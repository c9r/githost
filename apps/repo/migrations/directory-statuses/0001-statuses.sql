-- Whether everyone who can read a repository reads what agents say about it, as repo/facts carries it
-- (Repo.Settings.publicStatuses): a status that names two repositories is shown in either only while
-- the other is public with this on. Off everywhere until someone turns it on, so there's nothing to ask.
ALTER TABLE repos ADD COLUMN public_statuses INTEGER NOT NULL DEFAULT 0;
