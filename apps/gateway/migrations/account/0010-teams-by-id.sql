-- Account aspect "account" v10: teams by id, so a Tenant's resync (teamPage) pages an org's team
-- memberships in (team id, login) order from indexes, without sorting them all each page.
CREATE INDEX IF NOT EXISTS teams_tid ON teams(tid);
