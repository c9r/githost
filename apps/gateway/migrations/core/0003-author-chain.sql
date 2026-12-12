-- Repo aspect "core" v3 (V2, agents-tree.md): a pull request's author's chain at opening (JSON
-- [{id, login, type}], creator first), so CI's fork-run approval (ci/store.ts writesHere) caps an
-- agent author by its chain as can() does. NULL: a person, a root agent, or a pull from before.
ALTER TABLE reviews ADD COLUMN author_chain TEXT;
