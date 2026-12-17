-- A repository's wiki is a repository of its own (program#395, wiki/wiki.ts). In the wiki, wiki_of is
-- its parent's id: who may read and write it is decided as for the parent (repo/can.ts). In the
-- parent, wiki_id is its wiki's, once made: what it tells when its name, owner, visibility or state
-- changes (wiki/sync).
ALTER TABLE repo ADD COLUMN wiki_of INTEGER;
ALTER TABLE repo ADD COLUMN wiki_id INTEGER;
-- In a wiki, the parent's row version its last sync reflected: an older one, arriving late, is ignored.
ALTER TABLE repo ADD COLUMN wiki_synced INTEGER;

