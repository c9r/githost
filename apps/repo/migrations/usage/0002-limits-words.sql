-- What a refusal and a warning name, beside the plan's name in the configuration: the plan's label
-- for people, the payer's login and its plan page. Account's `account/plan` carries them.
ALTER TABLE limits ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE limits ADD COLUMN account TEXT NOT NULL DEFAULT '';
ALTER TABLE limits ADD COLUMN page TEXT NOT NULL DEFAULT '';
