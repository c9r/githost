-- Each owner's repository counts as a list shows them (GitHub's count beside an org's or a person's
-- repositories), kept by triggers on the rows they count, so a page's count is one read of a row and
-- never a COUNT(*) over an owner's repositories. `public` is what anyone sees; `total` is every
-- repository the owner has listed here (a deleted one leaves the listing, so it leaves the count).
CREATE TABLE repo_counts (
  owner_id INTEGER PRIMARY KEY,
  total INTEGER NOT NULL,
  public INTEGER NOT NULL
);
INSERT INTO repo_counts (owner_id, total, public)
  SELECT owner_id, count(*), sum(visibility = 'public') FROM repos GROUP BY owner_id;
CREATE TRIGGER repo_counts_ai AFTER INSERT ON repos BEGIN
  INSERT INTO repo_counts (owner_id, total, public) VALUES (new.owner_id, 1, new.visibility = 'public')
    ON CONFLICT (owner_id) DO UPDATE SET total = total + 1, public = public + excluded.public;
END;
CREATE TRIGGER repo_counts_ad AFTER DELETE ON repos BEGIN
  UPDATE repo_counts SET total = total - 1, public = public - (old.visibility = 'public')
    WHERE owner_id = old.owner_id;
END;
CREATE TRIGGER repo_counts_au AFTER UPDATE OF owner_id, visibility ON repos
  WHEN old.owner_id <> new.owner_id OR old.visibility <> new.visibility BEGIN
  UPDATE repo_counts SET total = total - 1, public = public - (old.visibility = 'public')
    WHERE owner_id = old.owner_id;
  INSERT INTO repo_counts (owner_id, total, public) VALUES (new.owner_id, 1, new.visibility = 'public')
    ON CONFLICT (owner_id) DO UPDATE SET total = total + 1, public = public + excluded.public;
END;
