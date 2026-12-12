-- The R2 layout this repository's objects are stored in (src/layout.ts): 1, the layout every
-- repository has had so far. A later layout's migration marks the rewrite pending, and the
-- Repo DO's alarm moves the objects in bounded pages before it records the new version.
INSERT OR IGNORE INTO meta (k, v) VALUES ('r2_layout', '1');
