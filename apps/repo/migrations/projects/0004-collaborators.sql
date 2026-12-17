-- A Project's collaborators (GitHub's updateProjectV2Collaborators): a person's or an agent's own role
-- here, beside what their standing with the owner gives them. The higher of the two applies.
CREATE TABLE collaborators (
  account_id INTEGER PRIMARY KEY,
  login TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('User', 'Bot')),
  role TEXT NOT NULL CHECK (role IN ('read', 'write', 'admin')),
  updated_at INTEGER NOT NULL
);
