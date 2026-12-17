-- The pulls aspect, version 8: a pull a push to refs/for/<branch> opened (a proposal) has no head
-- branch. Its head_ref is '' (never a branch's name, so no push to a branch moves it) and its topic
-- is the push's (%topic=, or -o topic=; '' without one), never NULL; a branch's pull has NULL. A
-- later push by the same author to the same base with the same topic updates the newest open one.
ALTER TABLE pulls ADD COLUMN topic TEXT;
CREATE INDEX pulls_proposals ON pulls (base_ref, topic, number) WHERE topic IS NOT NULL;
