-- A repository's wiki is a repository of its own (program#395, wiki/wiki.ts). In the wiki, wiki_of is
-- its parent's id: who may read and write it is decided as for the parent (repo/can.ts). In the
-- parent, wiki_id is its wiki's, once made: what it tells when its name, owner, visibility or state
-- changes (wiki/sync).
ALTER TABLE repo ADD COLUMN wiki_of INTEGER;
ALTER TABLE repo ADD COLUMN wiki_id INTEGER;
-- In a wiki, the parent's row version its last sync reflected: an older one, arriving late, is ignored.
ALTER TABLE repo ADD COLUMN wiki_synced INTEGER;

-- has_wiki is on by default, as on GitHub. Until now it did nothing and every repository was stored
-- with it off, so a stored "off" can't be told from one somebody chose: both are turned on here. Off
-- now hides the wiki and refuses its first page (wiki/wiki-ops.ts make, repo/can.ts), and a
-- repository's admin can turn it off again.
UPDATE repo SET settings = json_set(settings, '$.hasWiki', json('true'));
