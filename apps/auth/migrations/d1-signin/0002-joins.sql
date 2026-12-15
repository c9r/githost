-- A join in progress, by identity: the key its directory claim carries (createAccount's joinKey),
-- so the next join by the same identity takes over a login a stopped join claimed. Made by the
-- join's first batch, kept while the join is unfinished, and deleted with the identity's link.

CREATE TABLE joins (
  provider TEXT NOT NULL,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  -- Random, base64url: it names nothing about the person.
  join_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, issuer, subject)
) STRICT;
-- The sweep takes the oldest first.
CREATE INDEX joins_created ON joins (created_at);
