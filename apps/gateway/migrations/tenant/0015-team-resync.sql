-- Tenant aspect "tenant" v15: one resync of the org's team memberships from its Account DO
-- (tenant.ts resyncTeams). Before tenant migration 13, a team membership delivered after its
-- member left the org and rejoined could come back, and nothing in the tenant tells such a row
-- from a right one. The Account DO's own record is the truth: the resync sets every membership to
-- it, a page a step, and rechecks the repositories of each team that changed.
INSERT INTO jobs (kind, arg)
  SELECT 'teams', '' WHERE EXISTS (SELECT 1 FROM team_members)
  ON CONFLICT (kind, arg) DO UPDATE SET after = '';
