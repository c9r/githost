-- The head a pull request's code owners were last asked to review at: asked once per head
-- (docs/api/pulls.md "Code owners"), so a reviewer taken off isn't asked again for that head.
CREATE TABLE owners_asked (
  number INTEGER PRIMARY KEY,
  head_oid TEXT NOT NULL
);
