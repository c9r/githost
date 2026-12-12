-- Tenant v4: a principal's direct grants by case-folded login, for GET /api/agents (Tenant.principals' grantRids), index-backed whatever the access table's size.
CREATE INDEX IF NOT EXISTS access_login_lc ON access(lower(login), rid);
