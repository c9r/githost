-- The codespaces aspect, version 1: GitHub's Codespaces secrets at one level, in the keys object of that
-- level (`r<repoId>` for a repository's, `a<accountId>` for a user's or an organization's). Program
-- projects/keys/notebooks/codespace-secrets.md, "The design".
--
-- A value is kept only as a box sealed to the engine's keys ring (KEYS_PUBLIC_KEYS), bound to
-- `codespace-secret <scope> <NAME>`: nothing in this Worker opens it. `place` is githost's one addition,
-- "where it may go" (lib's KeyPlace, as JSON); null is GitHub's own behavior, the value in the environment.
-- `visibility` and the selected repositories are an account level's only; a repository's secret has 'all'.
CREATE TABLE codespaces_secrets (
  name TEXT PRIMARY KEY,
  box TEXT NOT NULL,
  -- Up by one each time someone sets the value; a holder's write-back (a refreshed login) keeps it. A holder
  -- of an older version is told the value was set anew.
  version INTEGER NOT NULL,
  place TEXT,
  visibility TEXT NOT NULL CHECK (visibility IN ('all', 'private', 'selected')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by INTEGER NOT NULL
);

CREATE TABLE codespaces_selected (
  -- Removed with its secret, in the same transaction (codespaces-sql.ts deleteSecret).
  name TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (name, repo_id)
) WITHOUT ROWID;

CREATE INDEX codespaces_selected_repo ON codespaces_selected (repo_id);

-- GitHub's `public-key`: a libsodium pair, as `gh secret set --app codespaces` seals to. Its private half is
-- sealed under DATA_KEYS for this level and id alone, so a value sealed to one level's key is never kept at
-- another.
CREATE TABLE codespaces_key (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL
);
