-- Of the work a retirement handed back (TreeState.workHanded), what the agent's creator may not be
-- given, so the agent was only taken off: their notice counts the two apart. One row, once there's any.
CREATE TABLE HandBack (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  unreached INTEGER NOT NULL
) STRICT;
