-- The keys kept for one repository or account (src/keys). `tenant_id` is who answers for its agents: a
-- repository's payer, as Repo last said, and `generation` counts its transfers: a later one ends every use
-- here, and an earlier one is too late to say anything. `next` numbers keys and never goes back, so a removed key's id
-- is never another's.
CREATE TABLE keys_home (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  tenant_id INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  next INTEGER NOT NULL
);

-- `box` is the key sealed to the engine, bound to its id and to `place`'s hosts and headers (lib's
-- key-place.ts). Nothing here opens it. `about` is what it's for, as a person wrote it. `version` goes up with every change.
CREATE TABLE keys_saved (
  number INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  about TEXT NOT NULL,
  box TEXT NOT NULL,
  place TEXT NOT NULL,
  version INTEGER NOT NULL,
  saved_by INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  changed_by INTEGER NOT NULL,
  changed_at INTEGER NOT NULL
);

-- Who may use a key. `from_id` is 0 when a person gave it, else the agent that passed it on, and is part
-- of which row it is: one agent can hold a key both ways, and losing one leaves the other. Nothing
-- passes a key on yet, so every from_id is 0 and every may_pass_on is 0.
CREATE TABLE keys_users (
  number INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  from_id INTEGER NOT NULL,
  owner_id INTEGER NOT NULL,
  given_by INTEGER NOT NULL,
  given_at INTEGER NOT NULL,
  until INTEGER,
  may_pass_on INTEGER NOT NULL,
  PRIMARY KEY (number, agent_id, from_id)
) WITHOUT ROWID;
