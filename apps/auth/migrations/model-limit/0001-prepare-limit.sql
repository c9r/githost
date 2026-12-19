-- What the agent that started a session may start agents on (its grant's models and effort, #236),
-- kept with a start still being prepared: what the start is filled in with from its role's file or
-- its maker is checked against it. limitModels is a JSON array of model names; null in either: any.
ALTER TABLE SessionPrepare ADD COLUMN limitModels TEXT;
ALTER TABLE SessionPrepare ADD COLUMN limitEffort TEXT;
