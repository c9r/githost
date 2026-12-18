-- The machine aspect of the Account Domain (src/machine/): agents run on a person's own machine and
-- connected to githost through its plugin, with no runner (requirements §7, "a transcript from
-- someone's own computer").
--
-- At a person's own object: each machine their agents have connected from, and their answer for
-- its transcripts. `unasked` until they answer; nothing uploads from that machine until it's
-- `githost`. One answer per machine; later agents on it follow it.
CREATE TABLE MachineAnswer (
  accountId INTEGER NOT NULL,
  machineId TEXT NOT NULL,
  name TEXT NOT NULL,
  answer TEXT NOT NULL CHECK (answer IN ('githost', 'machine', 'unasked')),
  -- The first time one of their agents connected from it: when it became ready for them.
  askedAt INTEGER NOT NULL,
  answeredAt INTEGER,
  PRIMARY KEY (accountId, machineId)
) STRICT;

-- At an agent's own object: its sessions started on a machine by the agent itself (their Session
-- row's runner is 'machine:<id>'), and whether the plugin may upload their transcript, as the
-- machine's answer stood when the plugin last asked.
CREATE TABLE SessionMachine (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  machineId TEXT NOT NULL,
  name TEXT NOT NULL,
  transcripts TEXT NOT NULL CHECK (transcripts IN ('githost', 'machine', 'unasked')),
  PRIMARY KEY (accountId, session)
) STRICT;
-- A new answer for a machine reaches every session of the agent's there.
CREATE INDEX SessionMachineOn ON SessionMachine (accountId, machineId);
