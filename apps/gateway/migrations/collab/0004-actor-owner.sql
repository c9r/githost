-- Repo aspect "collab" v4: who acted for whom, on every pull request and issue action, not only
-- on authored rows (v2, v3). A Bot actor's account id, owner login and owner type are kept at
-- write from the actor (0 calls), so the timeline's `actor` and `closed_by` (and a merged pull
-- request's `merged_by`, which is its `closed_by`) show `agent_owner` as authors do. NULL on older
-- rows: shown without, never guessed.
ALTER TABLE issues ADD COLUMN closed_by_id INTEGER;
ALTER TABLE issues ADD COLUMN closed_by_owner TEXT;
ALTER TABLE issues ADD COLUMN closed_by_owner_type TEXT;
ALTER TABLE issue_events ADD COLUMN actor_id INTEGER;
ALTER TABLE issue_events ADD COLUMN actor_owner TEXT;
ALTER TABLE issue_events ADD COLUMN actor_owner_type TEXT;
