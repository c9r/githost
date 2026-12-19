-- The cancel-why aspect: why a run was canceled, kept on ci's row of it, so its page can say. `canceled_why` is
-- 'asked' (canceled_by_id, and its owner for an agent: who asked; null for a workflow's token),
-- 'replaced' (canceled_for_run: the newer run of its concurrency group that took its place) or
-- 'group' (the merge group it ran for went). The first reason given stands.
ALTER TABLE ci_runs ADD COLUMN canceled_why TEXT CHECK (canceled_why IN ('asked', 'replaced', 'group'));
ALTER TABLE ci_runs ADD COLUMN canceled_by_id INTEGER;
ALTER TABLE ci_runs ADD COLUMN canceled_by_owner_id INTEGER;
ALTER TABLE ci_runs ADD COLUMN canceled_for_run INTEGER;
