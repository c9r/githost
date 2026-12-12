-- An owner's repositories, counted at creation under a plan's repository limit (src/plans).
CREATE INDEX IF NOT EXISTS repos_owner ON repos (owner);
