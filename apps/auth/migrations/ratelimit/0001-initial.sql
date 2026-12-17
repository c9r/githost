-- The ratelimit aspect of the Account Domain (src/ratelimit/, docs/api/rate-limits.md). Its buckets,
-- an agent's leases on its owner's shared bucket and the secondary limit's hour of writes are held in
-- the object's memory (ratelimit-memory.ts), never in rows.
-- RateCap: the caps an owner or a site administrator set; no row means the defaults.
CREATE TABLE RateCap (
  accountId INTEGER PRIMARY KEY NOT NULL,
  core INTEGER,
  graphql INTEGER,
  writesPerMinute INTEGER,
  writesPerHour INTEGER
) STRICT;
