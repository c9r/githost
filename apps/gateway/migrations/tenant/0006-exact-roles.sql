-- Tenant v6 (4c-people): each grant's exact role (read, triage, write, maintain, admin) beside the
-- three-level one RANK_SQL compares, for GET /repos/:o/:r/collaborators' role_name and permissions.
-- Grants recorded before v6 have none and report their three-level role (reader → read, writer →
-- write) until they're next changed.
ALTER TABLE access ADD COLUMN exact TEXT;
ALTER TABLE team_grants ADD COLUMN exact TEXT;
