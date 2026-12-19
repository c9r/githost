-- Account aspect "session-codespace" v1 (program#394, GitHub's Codespaces API): an agent's machine, at the agent.
-- Its container's size as its last start in githost's own container left it (lib's agent-size.ts); null
-- while it has never run in one, or its last start was on a computer.
ALTER TABLE SessionState ADD COLUMN machineSize TEXT;
-- Its state as last told, written on a transition only (MECHANISMS.md §8): GitHub's words, when it
-- changed (ms: an older word arriving late changes nothing), and the idle timeout githostd runs it with,
-- in minutes (0: never shut for idleness; null: not said).
ALTER TABLE SessionState ADD COLUMN machineState TEXT
  CHECK (machineState IN ('Starting', 'Available', 'ShuttingDown', 'Shutdown', 'Failed'));
ALTER TABLE SessionState ADD COLUMN machineSince INTEGER;
ALTER TABLE SessionState ADD COLUMN machineIdleMinutes INTEGER;
-- The repository its last start in a container was for, by id: what its codespace is of. Null: a goal in
-- words, or none.
ALTER TABLE SessionState ADD COLUMN machineRepoId INTEGER;
-- Its machine as its home Tenant was last told it (account/machine), as JSON: a change is told once.
-- Null: never told.
ALTER TABLE SessionState ADD COLUMN machineTold TEXT;
