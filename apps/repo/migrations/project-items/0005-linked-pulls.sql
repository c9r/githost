-- An item says its issue's linked pull requests and its pull request's reviewers (projects.ts
-- LinkedPull, Reviewer), read here as its Project is told; a merge or close finds the issues a pull
-- named by issues' own index (issues/0022-xref-source.sql).
--
-- The items there already are told once, so theirs don't wait for their next change: one
-- project-items/facts message for each membership, as queueFacts queues them (priority 1 is
-- Queue.PRIORITY_BACKGROUND), in the queue's own shape (lib's actor/0003-coalesced.sql): one row per
-- (type, payload), so one already waiting is left as it is. Its messageId is the clock's, as
-- queue-sql.ts nextMessageId makes it, with each row's place after it.
INSERT INTO actor_queue (type, payload, messageId, priority, scheduled)
SELECT
  'project-items/facts',
  json_object('type', 'project-items/facts', 'number', number, 'projectId', project_id),
  unixepoch() * 1000000 + row_number() OVER (ORDER BY number, project_id),
  1,
  unixepoch() * 1000
FROM project_items WHERE pending = 0
ON CONFLICT (type, payload) DO NOTHING;
UPDATE project_items SET pending = 1 WHERE pending = 0;
