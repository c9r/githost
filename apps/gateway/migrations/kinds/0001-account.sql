-- Aspect "kinds" v1 (users-and-agents): a person's kind is "user", no longer "human", with no alias,
-- so rows stored before say so too. Columns hold the bare word; JSON holds it under keys that end in
-- "kind"/"Kind" (kind, author_kind, byKind, requested_reviewer_kind, ...), written by JSON.stringify,
-- so 'ind":"human"' matches each and nothing else: inside a JSON string a quote is escaped.
-- The Account DO: its own events.
UPDATE repo_events SET actor = replace(actor, 'ind":"human"', 'ind":"user"') WHERE actor LIKE '%ind":"human"%';
UPDATE repo_events SET payload = replace(payload, 'ind":"human"', 'ind":"user"') WHERE payload LIKE '%ind":"human"%';
