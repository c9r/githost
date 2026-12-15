-- Site administrators, a display copy of auth's Account row (AccountOps.putSiteAdmin writes both):
-- shown in every Users list, as GitHub shows site_admin. The partial index keeps the few of them
-- in login order, so a list merges the ones in its range with one bounded read.
ALTER TABLE accounts ADD COLUMN site_admin INTEGER NOT NULL DEFAULT 0;
CREATE INDEX accounts_site_admins ON accounts (login_lc) WHERE site_admin = 1;
