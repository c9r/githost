-- Repo aspect "collab" v3: a Bot author's owner's type beside its owner login, kept at write from
-- the actor (0 calls), so `agent_owner` is {login, type} (API.md). On the tables whose rows the
-- shapes show an author from: issues, comments, reviews (a pull request's author) and verdicts.
-- NULL on older rows: they show {login, type: null}, never a guessed type.
ALTER TABLE issues ADD COLUMN author_owner_type TEXT;
ALTER TABLE comments ADD COLUMN author_owner_type TEXT;
ALTER TABLE reviews ADD COLUMN author_owner_type TEXT;
ALTER TABLE verdicts ADD COLUMN by_owner_type TEXT;
