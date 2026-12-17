-- Whether a personal token is its person's own hands: 1 for gh's device flow, approved by the person
-- at their own terminal, whose acts are shown as the person's alone. 0 for any other, whose acts a
-- person makes through it are shown as its name's, "agent-programs, for c9r" (githost#112).
ALTER TABLE Token ADD COLUMN ownHands INTEGER NOT NULL DEFAULT 0;
