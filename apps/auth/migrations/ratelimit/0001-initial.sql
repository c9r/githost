-- The ratelimit aspect of the Account Domain (src/ratelimit/, docs/api/rate-limits.md).
-- RateBucket: a primary window per bucket ("core", "graphql", "web", and each with ":t:<tokenId>"
-- for that token's own use); reset is the window's end, epoch seconds.
CREATE TABLE RateBucket (
  accountId INTEGER NOT NULL,
  bucket TEXT NOT NULL,
  reset INTEGER NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (accountId, bucket)
) STRICT;
-- RateWrite: the secondary limit's sliding window, one row per content-creating write in the last
-- hour. Refused writes aren't recorded, so it holds at most an hour's limit of rows.
CREATE TABLE RateWrite (
  accountId INTEGER NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX RateWriteAt ON RateWrite (accountId, at);
-- RateCap: the caps an owner or a site administrator set; no row means the defaults.
CREATE TABLE RateCap (
  accountId INTEGER PRIMARY KEY NOT NULL,
  core INTEGER,
  graphql INTEGER,
  writesPerMinute INTEGER,
  writesPerHour INTEGER
) STRICT;
