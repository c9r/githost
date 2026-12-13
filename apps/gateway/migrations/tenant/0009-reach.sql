-- Tenant aspect "tenant" v9: logins whose repository count may have changed here, for the Registry's
-- account_reach (registry v9). A recheck that looks at a login, a repository's owner, and a view or
-- unview from another tenant each mark one; the alarm counts a page of them (agentStats' count) and
-- sends the ones homed here, or of no known home, to the Registry, which keeps only an account's
-- own home's count. `n` grows with each mark, so a send clears only the marks it counted.
CREATE TABLE IF NOT EXISTS reach_due (
  login TEXT PRIMARY KEY,
  n INTEGER NOT NULL DEFAULT 0
);
-- Everyone who may reach a repository here, once (local rows only; the alarm drains it a page at a
-- time). One statement per source: a Durable Object's SQLite allows few terms in a compound SELECT.
INSERT OR IGNORE INTO reach_due (login) SELECT lower(login) FROM access;
INSERT OR IGNORE INTO reach_due (login) SELECT lower(owner) FROM repos WHERE deleted = 0;
INSERT OR IGNORE INTO reach_due (login) SELECT lower(bot_owner) FROM accounts WHERE bot_owner IS NOT NULL;
INSERT OR IGNORE INTO reach_due (login) SELECT lower(login) FROM org_members WHERE role IS NOT NULL;
INSERT OR IGNORE INTO reach_due (login) SELECT lower(login) FROM team_members WHERE present = 1;
INSERT OR IGNORE INTO reach_due (login) SELECT lower(login) FROM site_admins WHERE admin = 1;
INSERT OR IGNORE INTO reach_due (login) SELECT lower(login) FROM views;
