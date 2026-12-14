-- Aspect "kinds" v1 (users-and-agents): a person's kind is "user", no longer "human", with no alias,
-- so rows stored before say so too. Columns hold the bare word; JSON holds it under keys that end in
-- "kind"/"Kind" (kind, author_kind, byKind, requested_reviewer_kind, ...), written by JSON.stringify,
-- so 'ind":"human"' matches each and nothing else: inside a JSON string a quote is escaped.
-- The Repo DO.
UPDATE reviews SET author_kind = 'user' WHERE author_kind = 'human';
UPDATE comments SET author_kind = 'user' WHERE author_kind = 'human';
UPDATE comments SET resolved_by_kind = 'user' WHERE resolved_by_kind = 'human';
UPDATE verdicts SET by_kind = 'user' WHERE by_kind = 'human';
UPDATE ref_log SET kind = 'user' WHERE kind = 'human';
UPDATE events SET kind = 'user' WHERE kind = 'human';
UPDATE issues SET author_kind = 'user' WHERE author_kind = 'human';
UPDATE issues SET closed_by_kind = 'user' WHERE closed_by_kind = 'human';
UPDATE milestones SET creator_kind = 'user' WHERE creator_kind = 'human';
UPDATE issue_assignees SET kind = 'user' WHERE kind = 'human';
UPDATE reactions SET user_kind = 'user' WHERE user_kind = 'human';
UPDATE issue_events SET actor_kind = 'user' WHERE actor_kind = 'human';
UPDATE pull_reviewers SET kind = 'user' WHERE kind = 'human';
UPDATE queue_entries SET enqueuer_kind = 'user' WHERE enqueuer_kind = 'human';
UPDATE branch_paths SET agent_kind = 'user' WHERE agent_kind = 'human';
UPDATE commit_pushes SET kind = 'user' WHERE kind = 'human';
UPDATE decisions SET author_kind = 'user' WHERE author_kind = 'human';
UPDATE releases SET author_kind = 'user' WHERE author_kind = 'human';
UPDATE release_assets SET uploader_kind = 'user' WHERE uploader_kind = 'human';
UPDATE repo_events SET actor = replace(actor, 'ind":"human"', 'ind":"user"') WHERE actor LIKE '%ind":"human"%';
UPDATE repo_events SET payload = replace(payload, 'ind":"human"', 'ind":"user"') WHERE payload LIKE '%ind":"human"%';
UPDATE issue_events SET data = replace(data, 'ind":"human"', 'ind":"user"') WHERE data LIKE '%ind":"human"%';
UPDATE reviews SET auto_merge = replace(auto_merge, 'ind":"human"', 'ind":"user"') WHERE auto_merge LIKE '%ind":"human"%';
UPDATE hook_deliveries SET request = replace(request, 'ind":"human"', 'ind":"user"') WHERE request LIKE '%ind":"human"%';
UPDATE branch_paths_pending SET actor = replace(actor, 'ind":"human"', 'ind":"user"') WHERE actor LIKE '%ind":"human"%';
UPDATE watch_pages SET actor = replace(actor, 'ind":"human"', 'ind":"user"') WHERE actor LIKE '%ind":"human"%';
UPDATE watch_pending SET actor = replace(actor, 'ind":"human"', 'ind":"user"') WHERE actor LIKE '%ind":"human"%';
UPDATE record_issues SET decided_author = replace(decided_author, 'ind":"human"', 'ind":"user"') WHERE decided_author LIKE '%ind":"human"%';
UPDATE record_issues SET asked_author = replace(asked_author, 'ind":"human"', 'ind":"user"') WHERE asked_author LIKE '%ind":"human"%';
UPDATE record_issues SET feedback_author = replace(feedback_author, 'ind":"human"', 'ind":"user"') WHERE feedback_author LIKE '%ind":"human"%';
UPDATE record_issues_next SET decided_author = replace(decided_author, 'ind":"human"', 'ind":"user"') WHERE decided_author LIKE '%ind":"human"%';
UPDATE record_issues_next SET asked_author = replace(asked_author, 'ind":"human"', 'ind":"user"') WHERE asked_author LIKE '%ind":"human"%';
UPDATE record_issues_next SET feedback_author = replace(feedback_author, 'ind":"human"', 'ind":"user"') WHERE feedback_author LIKE '%ind":"human"%';
UPDATE record_history SET author = replace(author, 'ind":"human"', 'ind":"user"') WHERE author LIKE '%ind":"human"%';
UPDATE record_summary SET body = replace(body, 'ind":"human"', 'ind":"user"') WHERE body LIKE '%ind":"human"%';
UPDATE record_projects SET body = replace(body, 'ind":"human"', 'ind":"user"') WHERE body LIKE '%ind":"human"%';
UPDATE record_activity SET body = replace(body, 'ind":"human"', 'ind":"user"') WHERE body LIKE '%ind":"human"%';
