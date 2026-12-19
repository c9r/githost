-- What's asked of a person, as Home offers it (slots/asks.ts): `ask` is the kind (review, key,
-- assigned, mention) while it stands and null once it's answered, so the partial index holds only live
-- ones. ask_card: who asked, their opening words, and the issue it's for. ask_at orders them.
-- ask_done: the newest version the person pressed Done at; only something asked since is an ask again.
ALTER TABLE slots ADD COLUMN ask TEXT;
ALTER TABLE slots ADD COLUMN ask_at INTEGER;
ALTER TABLE slots ADD COLUMN ask_card TEXT;
ALTER TABLE slots ADD COLUMN ask_done INTEGER NOT NULL DEFAULT 0;
CREATE INDEX slots_ask ON slots (ask, repo_id, ask_at) WHERE ask IS NOT NULL;
