-- Repo aspect "queue" v2: the enqueuer's owner (login, id, type) and chain, kept at enqueue from the
-- actor. Every write the queue makes for an entry is the enqueuer's (pulls/queue.ts enqueuerOf):
-- its group refs, the base's fast-forward, the merge. Without these, a queue landing an agent
-- enqueued recorded the agent with no one it acted for. NULL on older rows: recorded without.
ALTER TABLE queue_entries ADD COLUMN enqueuer_owner TEXT;
ALTER TABLE queue_entries ADD COLUMN enqueuer_owner_id INTEGER;
ALTER TABLE queue_entries ADD COLUMN enqueuer_owner_type TEXT;
ALTER TABLE queue_entries ADD COLUMN enqueuer_chain TEXT;
