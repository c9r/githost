-- Who could read the repository when a status was said: its visibility then. Someone without a role
-- here is shown only what was said while they could already read it, so a repository made public
-- doesn't publish what was said before. NULL is one kept before this, which they aren't shown.
ALTER TABLE said ADD COLUMN visibility TEXT;
