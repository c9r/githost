-- Registering pushes per UTC day (store.ts REGISTERING_PER_DAY): each new register.ts run once in
-- the Loader to register is a new Dynamic Worker, billed per unique Worker per day, so a
-- repository registers at most so many a day. `day`: days since the epoch, UTC. A week is kept.
CREATE TABLE push_hook_registering (
  day INTEGER PRIMARY KEY,
  count INTEGER NOT NULL
);
