-- Aspect "kinds" v1 (users-and-agents): a person's kind is "user", no longer "human", with no alias,
-- so rows stored before say so too. Columns hold the bare word; JSON holds it under keys that end in
-- "kind"/"Kind" (kind, author_kind, byKind, requested_reviewer_kind, ...), written by JSON.stringify,
-- so 'ind":"human"' matches each and nothing else: inside a JSON string a quote is escaped.
-- The Tenant DO: the feed and the review index.
UPDATE feed SET kind = 'user' WHERE kind = 'human';
UPDATE feed SET data = replace(data, 'ind":"human"', 'ind":"user"') WHERE data LIKE '%ind":"human"%';
UPDATE review_index SET data = replace(data, 'ind":"human"', 'ind":"user"') WHERE data LIKE '%ind":"human"%';
