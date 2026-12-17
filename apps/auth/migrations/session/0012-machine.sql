-- Account aspect "session" v12 (program#394, GitHub's Codespaces REST): an agent's machine.
-- At the agent: the size of its container as its last start in githost's own container left it
-- (lib's agent-size.ts), null while it has never run in one or its last start was on a computer;
-- and when someone last woke its machine for a visit, the agent left asleep (wakeMachine).
ALTER TABLE SessionState ADD COLUMN machineSize TEXT;
ALTER TABLE SessionState ADD COLUMN machineWokenAt INTEGER;
-- At its owner, as the agent told it (session/listed): the same size (null: it has no machine, and
-- no codespace lists it), whose Claude login it runs on (Remote Control's setBy; null: nobody's), and
-- the repository its latest goal is in (`owner/name`; null: none).
ALTER TABLE SessionListed ADD COLUMN machineSize TEXT;
ALTER TABLE SessionListed ADD COLUMN machineLoginOf INTEGER;
ALTER TABLE SessionListed ADD COLUMN machineRepo TEXT;
