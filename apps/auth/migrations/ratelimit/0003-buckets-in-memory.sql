-- Ratelimit, version 3: an Account's buckets, an agent's leases on its owner's shared bucket and the
-- secondary limit's hour of writes are the object's memory now (ratelimit-memory.ts), so their tables
-- go. IF EXISTS because an Account made while githost.ai ran ab9c958a33's edited 0001 (RateCap only)
-- has no RateBucket or RateWrite, and never applied 0002's RateLease. RateWriteAt goes with RateWrite.
DROP TABLE IF EXISTS RateBucket;
DROP TABLE IF EXISTS RateWrite;
DROP TABLE IF EXISTS RateLease;
