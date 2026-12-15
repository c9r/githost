-- What each event is about, as a reader names it: the subject (an issue's or a pull request's
-- number, a ref's name, a run's id), and for an issue or a pull request its title at the event.
ALTER TABLE feed_events ADD COLUMN subject_kind TEXT;
ALTER TABLE feed_events ADD COLUMN subject_id TEXT;
ALTER TABLE feed_events ADD COLUMN title TEXT;
