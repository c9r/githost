-- What a search result shows of a public repository beyond its text (src/facts.ts PublicEntry):
-- its owner's id, its fork parent, when it changed, its last push, its refs and open pull
-- requests, as one JSON object. Kept like the description: only while public, NULL otherwise, so
-- search's root answers a whole result from the store alone.
ALTER TABLE repo_facts ADD COLUMN entry TEXT;
