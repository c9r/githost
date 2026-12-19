-- What the agent itself has spent, in micro-dollars, wherever it was charged: a running total its
-- home Tenant tells its own spending from (Home's spend, MECHANISMS.md). Counted from now on.
ALTER TABLE SpendTold ADD COLUMN own INTEGER NOT NULL DEFAULT 0;
-- When that total began: its first spend. A home that first hears it long after starts counting there.
ALTER TABLE SpendTold ADD COLUMN ownSince INTEGER;
