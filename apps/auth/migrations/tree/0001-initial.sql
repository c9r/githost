-- The tree aspect (src/tree/): the agents this account made, and what a revocation still owes them
-- and its listing. One TreeState row in every Account, made here.

-- The agents this account made, or that moved up to it: a revoke reaches them from here.
CREATE TABLE TreeChild (
  childId INTEGER PRIMARY KEY NOT NULL,
  addedAt INTEGER NOT NULL
) STRICT;

CREATE TABLE TreeState (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  -- The listing (an agent's owner, or the directory for a person) is still to be told whether this
  -- account is revoked, as of markAt (this object's clock): a late older mark changes nothing there.
  listedDirty INTEGER NOT NULL CHECK (listedDirty IN (0, 1)),
  markAt INTEGER NOT NULL,
  -- A revocation's cascade through TreeChild while it runs (cascadeAt set): children with ids past
  -- `after` are still to be revoked; `gen` goes up when a child joins meanwhile, so a page that
  -- finds it changed keeps the rewound cursor; `reached` counts the children revoked so far.
  cascadeAt INTEGER,
  after INTEGER NOT NULL,
  gen INTEGER NOT NULL,
  reached INTEGER NOT NULL,
  -- A tree/step message is queued (one at a time), and the failures in a row before it.
  queued INTEGER NOT NULL CHECK (queued IN (0, 1)),
  attempt INTEGER NOT NULL
) STRICT;
INSERT INTO TreeState (id, listedDirty, markAt, cascadeAt, after, gen, reached, queued, attempt)
VALUES (1, 0, 0, NULL, 0, 0, 0, 0, 0);
