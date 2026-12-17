-- Who was told of an ask (program projects/keys/notebooks/key-asks.md): the people Repo delivered it to, as
-- [{id, login}], so a give or a decline settles each one's line, and a repeat ask tells nobody again.
ALTER TABLE keys_asks ADD COLUMN told TEXT NOT NULL DEFAULT '[]';
