-- Which values an issue file's last indexed change touched (the gateway's changed_keys), for
-- watches: a change to the board's order key alone (a reorder), or to no value (front matter
-- reformatted), rings no one. A JSON list of front-matter keys, with "#title" and "#body" for the
-- title and the text; NULL when there's nothing to compare with (a new file, a rebuild's row),
-- which is never quiet. An unchanged file keeps its value: the change it describes is still its last.
ALTER TABLE record_files ADD COLUMN changed_keys TEXT;
ALTER TABLE record_files_next ADD COLUMN changed_keys TEXT;
