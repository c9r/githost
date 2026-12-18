-- A repository's wiki is a repository of its own (program#395), named `<parent>.wiki`, so git's
-- `owner/x.wiki.git` and every front find it by name like any other. wiki_of is its parent's id:
-- a rename or transfer of the parent moves its wiki in the same batch (repos.ts), and the counts
-- leave wikis out, since a wiki isn't one of the owner's repositories but a part of one.
ALTER TABLE repos ADD COLUMN wiki_of INTEGER;
CREATE UNIQUE INDEX repos_wiki_of ON repos (wiki_of) WHERE wiki_of IS NOT NULL;

DROP TRIGGER repo_counts_insert;
DROP TRIGGER repo_counts_delete;
DROP TRIGGER repo_counts_update;

CREATE TRIGGER repo_counts_insert AFTER INSERT ON repos
  WHEN NEW.state = 'ready' AND NEW.wiki_of IS NULL
BEGIN
  INSERT INTO repo_counts (owner_id, n) VALUES (NEW.owner_id, 1)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER repo_counts_delete AFTER DELETE ON repos
  WHEN OLD.state = 'ready' AND OLD.wiki_of IS NULL
BEGIN
  UPDATE repo_counts SET n = n - 1 WHERE owner_id = OLD.owner_id;
END;

CREATE TRIGGER repo_counts_update AFTER UPDATE OF state, owner_id ON repos
  WHEN NEW.wiki_of IS NULL AND ((OLD.state = 'ready') OR (NEW.state = 'ready'))
BEGIN
  UPDATE repo_counts SET n = n - 1 WHERE owner_id = OLD.owner_id AND OLD.state = 'ready';
  INSERT INTO repo_counts (owner_id, n)
    SELECT NEW.owner_id, 1 WHERE NEW.state = 'ready'
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1;
END;
