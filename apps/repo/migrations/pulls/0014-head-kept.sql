-- When a pull whose head repository was deleted came to have its head among this repository's own
-- packs (plat-git, githost#18): a public head's packs listed here as it went, or the pull's head
-- adopted here (forks/adopt), or found here already. From then on refs/pull/<n>/head is advertised
-- again, as GitHub keeps it; before, git would be told of a commit this repository can't serve.
ALTER TABLE pulls ADD COLUMN head_kept_at INTEGER;
