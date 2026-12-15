-- Whether a received grant's repository is public at its Tenant, as the `granted` item last said:
-- the home lists a person's public grants elsewhere to anyone signed in, and the rest only to the
-- person and their agents (it doesn't know who else reads a private one). The sender re-sends
-- `granted` when the repository's visibility changes, so the flag follows it.
ALTER TABLE received_grants ADD COLUMN public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1));
