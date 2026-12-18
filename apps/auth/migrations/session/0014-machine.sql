-- Account aspect "session" v13 (program#394, GitHub's Codespaces REST): an agent's machine, at the agent.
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
