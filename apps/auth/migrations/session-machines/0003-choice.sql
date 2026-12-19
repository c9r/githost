-- At an agent's own object: the answer the person asked about a machine gave for this agent alone
-- (requirements §7: one answer per machine, changeable per agent on the agent's page). Where it's
-- set, it stands in place of their answer for the machine (machine-ops.ts askPerson).
CREATE TABLE MachineChoice (
  accountId INTEGER NOT NULL,
  machineId TEXT NOT NULL,
  askedId INTEGER NOT NULL,
  answer TEXT NOT NULL CHECK (answer IN ('githost', 'machine')),
  at INTEGER NOT NULL,
  PRIMARY KEY (accountId, machineId, askedId)
) STRICT;
