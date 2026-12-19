-- An agent's lease on its owner's shared bucket (docs/api/rate-limits.md): `granted` requests of
-- `resource` ("core" or "graphql") the owner's Account gave it for the owner's window ending at
-- `reset` (epoch seconds), of which it has spent `used`. `ownerLimit` and `ownerUsed` are the owner's
-- bucket as the lease saw it, for the headers of a refusal; `askedAt` when it last asked (epoch
-- seconds). An agent asks again once it's spent, and after an empty answer, not for a minute.
CREATE TABLE RateLease (
  accountId INTEGER NOT NULL,
  resource TEXT NOT NULL,
  reset INTEGER NOT NULL,
  granted INTEGER NOT NULL,
  used INTEGER NOT NULL,
  ownerLimit INTEGER NOT NULL,
  ownerUsed INTEGER NOT NULL,
  askedAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, resource)
) STRICT;
