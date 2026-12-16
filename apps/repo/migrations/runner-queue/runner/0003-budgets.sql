-- Whether the runner can keep a budget (it has githost's plugin), as its last report said; null until
-- it has reported.
ALTER TABLE runner ADD COLUMN budgets INTEGER CHECK (budgets IN (0, 1));
