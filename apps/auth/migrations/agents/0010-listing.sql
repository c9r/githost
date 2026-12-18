-- The owner's listing row (MECHANISMS.md §1, "Reading agents as a team"): OwnedAgent becomes the one
-- row per agent the agents pages, GET /user/agents and GET /orgs/:org/agents read, and SessionListed
-- (its second, partial copy) folds into it. Each field is the agent's own object's copy, pushed on
-- change (session/listed), never read from the agent's object at list time.
--
-- path: the creator chain inside this owner as fixed-width segments (16 hex digits of each id, the
-- root first), so a subtree is one range of the path index and the tree is one read in path order,
-- siblings in the order they were made. At most MAX_CLAIMS_CHAIN + 1 segments. NULL until made.
ALTER TABLE OwnedAgent ADD COLUMN path TEXT;
-- How many live agents it made: kept on make, move and retire, never counted at read.
ALTER TABLE OwnedAgent ADD COLUMN created INTEGER NOT NULL DEFAULT 0 CHECK (created >= 0);
-- The generation of the agent's last push here: an older one arriving late changes nothing.
ALTER TABLE OwnedAgent ADD COLUMN listedGeneration INTEGER NOT NULL DEFAULT 0;
-- Its run as its compact state (Session.Compact).
ALTER TABLE OwnedAgent ADD COLUMN runState TEXT NOT NULL DEFAULT 'none'
  CHECK (runState IN ('starting', 'running', 'asleep', 'stopping', 'ended', 'unheard', 'none'));
ALTER TABLE OwnedAgent ADD COLUMN runSince INTEGER;
ALTER TABLE OwnedAgent ADD COLUMN runSession TEXT;
ALTER TABLE OwnedAgent ADD COLUMN goal TEXT;
-- Its stop, if one stands: when, whose login, as what (Stop.Rank), and why in their words.
ALTER TABLE OwnedAgent ADD COLUMN stoppedAt INTEGER;
ALTER TABLE OwnedAgent ADD COLUMN stoppedBy TEXT;
ALTER TABLE OwnedAgent ADD COLUMN stoppedRank TEXT;
ALTER TABLE OwnedAgent ADD COLUMN stoppedWhy TEXT;
-- Its reported usage and budget, as SessionListed kept them. Updated in place, never indexed.
ALTER TABLE OwnedAgent ADD COLUMN usageOutput INTEGER;
ALTER TABLE OwnedAgent ADD COLUMN activity TEXT CHECK (activity IN ('working', 'idle'));
ALTER TABLE OwnedAgent ADD COLUMN activitySince INTEGER;
ALTER TABLE OwnedAgent ADD COLUMN budget INTEGER;
ALTER TABLE OwnedAgent ADD COLUMN budgetSpent INTEGER;
ALTER TABLE OwnedAgent ADD COLUMN budgetAllotted INTEGER;
-- JSON array of model ids priced at the dearest.
ALTER TABLE OwnedAgent ADD COLUMN budgetUnpriced TEXT;
ALTER TABLE OwnedAgent ADD COLUMN budgetExhaustedAt INTEGER;
-- When its state last changed (run, stop, budget spent or funded, made, moved): what the changed
-- order sorts by. A spend that changes nothing else leaves it, so spend never touches an index.
ALTER TABLE OwnedAgent ADD COLUMN changedAt INTEGER NOT NULL DEFAULT 0;
-- Whether it waits on its owner: suspended for a cause the owner can undo (stopped, budget spent).
ALTER TABLE OwnedAgent ADD COLUMN ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1));

-- The tree, and a subtree as a range.
CREATE INDEX OwnedAgentPath ON OwnedAgent (path) WHERE retiredAt IS NULL AND made = 1;
-- Newest change first.
CREATE INDEX OwnedAgentChanged ON OwnedAgent (changedAt, accountId) WHERE retiredAt IS NULL AND made = 1;
-- Those waiting on their owner, newest change first: a few, whatever the team's size.
CREATE INDEX OwnedAgentReady ON OwnedAgent (changedAt, accountId)
  WHERE ready = 1 AND retiredAt IS NULL AND made = 1;

-- Agents made before this: their paths from their creators, root first, and their counts.
WITH RECURSIVE T (id, path, depth) AS (
  SELECT accountId, printf('%016x', accountId), 1 FROM OwnedAgent o
  WHERE made = 1 AND NOT EXISTS (SELECT 1 FROM OwnedAgent c WHERE c.accountId = o.creatorId AND c.made = 1)
  UNION ALL
  SELECT o.accountId, T.path || printf('%016x', o.accountId), T.depth + 1
  FROM T JOIN OwnedAgent o ON o.creatorId = T.id WHERE o.made = 1 AND T.depth <= 9
)
UPDATE OwnedAgent SET path = (SELECT path FROM T WHERE T.id = OwnedAgent.accountId) WHERE made = 1;
UPDATE OwnedAgent SET created = (
  SELECT count(*) FROM OwnedAgent c WHERE c.creatorId = OwnedAgent.accountId AND c.retiredAt IS NULL AND c.made = 1
);
