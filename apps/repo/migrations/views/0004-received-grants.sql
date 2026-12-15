-- A home's copy of the direct grants its accounts hold at other Tenants (views items `granted` and
-- `ungranted`, in each sender's outbox order): the repository and the role as granted there. What
-- the agent pages list as an agent's repositories outside its home, read with no call. The role is
-- the grant's, before the cap the agent's chain may put on it at that Tenant.
CREATE TABLE received_grants (
  account_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'triage', 'write', 'maintain', 'admin')),
  PRIMARY KEY (account_id, repo_id)
);
CREATE INDEX received_grants_tenant ON received_grants (account_id, tenant_id);
