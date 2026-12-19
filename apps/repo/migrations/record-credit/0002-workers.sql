-- The agents who have worked here are those githost saw push here (record-ops.ts compute), never the
-- ones a commit's author line names. Those kept before by an author line alone go. The table says
-- whose agent a bare assignee is, for display: the repository owner's own agents are found by name
-- without it. One read of commit_pushes, once.
DELETE FROM record_workers WHERE account_id NOT IN (SELECT agent_id FROM commit_pushes WHERE agent_id IS NOT NULL);
