-- The overlaps aspect (MECHANISMS.md §5, "Overlaps, redesigned"): one row per open branch holding
-- the paths it changes against its base, read by the `overlaps` check run on pull requests (and,
-- by §5, by a push's response).
--
-- ref: the full ref, refs/heads/<branch>, or refs/pull/<n>/head for a pull request whose head isn't
-- a branch here (a fork's, a refs/for proposal's). pull: the open pull request with this head, if
-- any; its merge/compute writes the row against the pull request's base. Written only when what it
-- holds changed; deleted when its branch merges or is deleted: bounded by open branches (a cap of
-- live state). Derived: nothing here is exported. paths: sorted, newline-joined, at most CAP_PATHS
-- (overlaps.ts). wide: 'capped' past the cap, 'unrelated' when the head shares no history with its
-- base (paths then empty). listed: the pull requests its last check named, a JSON list, so a change
-- or a close re-checks exactly those. A check reads the others by ref, a page at a time.
CREATE TABLE overlap_branches (
  ref TEXT PRIMARY KEY,
  base_ref TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  paths TEXT NOT NULL,
  wide TEXT,
  pull INTEGER,
  listed TEXT NOT NULL DEFAULT '[]'
) WITHOUT ROWID;
-- A pull request's row, by its number.
CREATE UNIQUE INDEX overlap_branches_pull ON overlap_branches (pull) WHERE pull IS NOT NULL;
