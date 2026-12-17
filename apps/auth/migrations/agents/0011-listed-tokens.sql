-- What an agent has used, by what it costs: beside its output (usageOutput), the tokens read afresh and
-- those read from the cache. NULL until it has used any.
ALTER TABLE OwnedAgent ADD COLUMN usageUncached INTEGER;
ALTER TABLE OwnedAgent ADD COLUMN usageCached INTEGER;
