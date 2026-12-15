-- auth's D1 `signin` (system-design.md, Storage): sign-in's lookups, bound only by auth's service
-- scope. External identities linked to people, the instance's sign-in settings, invitations, and
-- the site-administrator list (a copy for listing; each Account's row is the authority).
-- Accounts are named by id, never by login, so a rename changes nothing here.

CREATE TABLE identities (
  provider TEXT NOT NULL,
  -- Who vouches for the subject: the OIDC issuer, or GitHub's web origin. A subject means nothing
  -- without it (an operator who points a provider elsewhere must not sign anyone in as old ids).
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  -- The provider's verified email when last seen, lowercased; null when it sent none.
  email TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  PRIMARY KEY (provider, issuer, subject)
) STRICT;
CREATE INDEX identities_account ON identities (account_id);
CREATE INDEX identities_email ON identities (email) WHERE email IS NOT NULL;

-- One row per setting (join policy, instance name, the first-administrator claim), JSON values.
CREATE TABLE settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE invites (
  -- Lowercased.
  email TEXT PRIMARY KEY NOT NULL,
  invited_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  used_by INTEGER,
  used_at INTEGER
) STRICT;

-- Site administrators, for listing them; an administrator check reads the person's Account row.
CREATE TABLE admins (
  account_id INTEGER PRIMARY KEY NOT NULL,
  since INTEGER NOT NULL
) STRICT;

-- A batch's preconditions (@githost/directory/d1 `refuse`): inserting a reason fails its named
-- CHECK, which rolls the whole batch back and names why. Nothing is ever stored here.
CREATE TABLE refusals (
  reason TEXT NOT NULL,
  CONSTRAINT refused_upgrading CHECK (reason != 'upgrading'),
  CONSTRAINT refused_claimed CHECK (reason != 'claimed'),
  CONSTRAINT refused_admission CHECK (reason != 'admission'),
  CONSTRAINT refused_stale CHECK (reason != 'stale')
);
