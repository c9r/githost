-- The ledger aspect of the Account Domain (src/budget/), at an agent's own object.
--
-- A budget belongs to one agent and covers the agents under it, unless one is given its own share.
-- Everything that happens to it is an entry here: money in, money handed on, and what each agent
-- spent. What's left is the sum, and nothing else is kept of it: its totals, its pace, what went to
-- an issue or a day are all read from these rows (src/budget/ledger.ts).
CREATE TABLE Ledger (
  accountId INTEGER NOT NULL,
  -- Names the act: a call to Claude, a turn and its model, a funding. Seen twice, it counts once.
  id TEXT NOT NULL,
  -- open: a limit begins, here or for the agent given a share. transfer: money in or out. close: a
  -- share ends, and what's left of it moves. spend: what an agent used.
  kind TEXT NOT NULL CHECK (kind IN ('open', 'transfer', 'close', 'spend')),
  at INTEGER NOT NULL,
  -- Money in is positive; money handed on or spent is negative.
  microUsd INTEGER NOT NULL,
  -- A spend: who spent it. The rest: whose share it's of, this account's own or the agent's given it.
  agentId INTEGER NOT NULL,
  -- The budget the money came from or went to (NULL: people's), and who moved it.
  otherId INTEGER,
  byId INTEGER,
  -- A spend: the session, what that was set on (Session.goalKey) and the rule that started it.
  session TEXT,
  goal TEXT,
  rule TEXT,
  model TEXT,
  -- A spend's tokens: read afresh (cache writes included), read from the cache, and written.
  uncached INTEGER NOT NULL DEFAULT 0,
  cached INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (accountId, id)
) STRICT, WITHOUT ROWID;

-- Whose budget this agent spends from: the newest row. Its own id is a budget of its own. The older
-- rows say whose ledgers hold what it spent before. An agent with no row isn't set up, and spends
-- nothing.
CREATE TABLE SpendsFrom (
  accountId INTEGER NOT NULL,
  since INTEGER NOT NULL,
  budgetId INTEGER NOT NULL,
  PRIMARY KEY (accountId, since)
) STRICT, WITHOUT ROWID;
