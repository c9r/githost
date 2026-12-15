-- A workflow job's claims permissions (design/repo.md, ci): what its `permissions:` asked, capped to
-- what a job's claims carry (lib's capPerms), as JSON. NULL takes the default, contents and metadata
-- read, as GitHub's restricted default GITHUB_TOKEN.
ALTER TABLE ci_checks ADD COLUMN perms TEXT;
