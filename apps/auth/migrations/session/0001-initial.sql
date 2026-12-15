-- The session aspect of the Account Domain (src/session/). Ported from the gateway's
-- sessions/0001 to 0011 (src/runners/sessions-sql.ts), keyed by account ids.
--
-- At an agent's own object: its sessions, each one conversation on one of its owner's runners, the
-- record of what is (the runner's RunnerQueue holds what githost wants on the runner). At most one
-- is live (starting, running or asleep); a stopping one may overlap the next while a renew runs.
CREATE TABLE Session (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  runner TEXT NOT NULL,
  -- The runner's owner: the agent's owner, a person or an organization.
  runnerOwnerId INTEGER NOT NULL,
  harness TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'asleep', 'stopping', 'ended')),
  since INTEGER NOT NULL,
  startedAt INTEGER NOT NULL,
  startedBy INTEGER NOT NULL,
  -- JSON, Session.Goal; null for none.
  goal TEXT,
  message TEXT,
  -- The session this one renewed (a fresh start), and the stopped one whose conversation it resumes.
  renews TEXT,
  resumes TEXT,
  -- Whether it resumed: null until its runner answers, or when it resumes none.
  resumed INTEGER CHECK (resumed IN (0, 1)),
  freshWhy TEXT,
  nativeId TEXT,
  workdir TEXT,
  endedAt INTEGER,
  endedWhy TEXT,
  -- Running, but nothing takes its deliveries (since when); null once it moves.
  unheardAt INTEGER,
  goalSetAt INTEGER NOT NULL,
  goalSetBy INTEGER NOT NULL,
  -- 0 at start, one more each time the goal is set anew.
  goalVersion INTEGER NOT NULL,
  -- Who asked it to end (stop, renew); null when its runner ended it, or it hasn't.
  endedBy INTEGER,
  -- Who last woke it and when ("Woken by …"): the author a wake was judged for, or whoever woke
  -- it by hand; null until something does.
  wokenBy INTEGER,
  wokenAt INTEGER,
  -- JSON, the runner's kept work at its end (lib's Inbound.KeptWork[]).
  kept TEXT,
  -- The RunnerQueue outbox seq of the last move applied: a move at or below it changes nothing.
  lastMoveSeq INTEGER NOT NULL,
  PRIMARY KEY (accountId, id)
) STRICT;
CREATE UNIQUE INDEX SessionOneLive ON Session (accountId)
  WHERE state IN ('starting', 'running', 'asleep');
CREATE INDEX SessionStarted ON Session (accountId, startedAt, id);
CREATE INDEX SessionEnded ON Session (accountId, startedAt) WHERE state = 'ended';

-- SessionGuide: a session's role and the guide it runs with, while the session is kept. setAt is
-- strictly increasing across recasts (MAX(now, last + 1)), so each recast is said once; a role set
-- at the start is setAt = the session's startedAt.
CREATE TABLE SessionGuide (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  role TEXT NOT NULL,
  program TEXT NOT NULL,
  commitId TEXT NOT NULL,
  -- JSON array of paths.
  files TEXT NOT NULL,
  cut INTEGER NOT NULL CHECK (cut IN (0, 1)),
  text TEXT NOT NULL,
  setAt INTEGER NOT NULL,
  setBy INTEGER NOT NULL,
  PRIMARY KEY (accountId, session)
) STRICT;

-- SessionState: one row per agent. Its compact state (what lists show), the latest take notify
-- reported (on the Inbox's clock, so a wake from before it marks nothing), the newest start among
-- the sessions retention let go, and the owner listing's wake mark: `listedGeneration` goes up with
-- each change the owner should hear, and `listedDirty` is set while a session/listed message is
-- queued for it.
CREATE TABLE SessionState (
  accountId INTEGER PRIMARY KEY NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'asleep', 'stopping', 'ended', 'unheard', 'none')),
  since INTEGER,
  session TEXT,
  heardAt INTEGER NOT NULL,
  prunedBefore INTEGER,
  listedGeneration INTEGER NOT NULL,
  listedDirty INTEGER NOT NULL CHECK (listedDirty IN (0, 1))
) STRICT;

-- At an owner's object (a person's or an organization's): each of its agents' compact state, its
-- reported usage and its budget, as the agent's own object last told them (session/listed). A told
-- generation at or below the row's changes nothing. The runner its live session is on is
-- RunnerPlacement (src/runner/), written with it.
--
-- Usage (Session.UsageListed): its tokens summed across its sessions and models, and what its live
-- session is doing; all null until it has reported (usageRequests null is none). Budget
-- (Budget.State, micro-dollars): null until it has one or spends (budgetSpent null is none);
-- `budget` null within one is unlimited.
CREATE TABLE SessionListed (
  accountId INTEGER NOT NULL,
  agentId INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'asleep', 'stopping', 'ended', 'unheard', 'none')),
  since INTEGER,
  session TEXT,
  usageRequests INTEGER,
  usageInput INTEGER,
  usageOutput INTEGER,
  usageCacheCreation INTEGER,
  usageCacheRead INTEGER,
  activity TEXT CHECK (activity IN ('working', 'idle')),
  activitySince INTEGER,
  budget INTEGER,
  budgetSpent INTEGER,
  budgetAllotted INTEGER,
  -- JSON array of model ids priced at the dearest.
  budgetUnpriced TEXT,
  budgetExhaustedAt INTEGER,
  PRIMARY KEY (accountId, agentId)
) STRICT;
