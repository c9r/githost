-- The Tenant Domain's entity row: one per object, written by its construction (POST /).
-- tenantId is the account it's named for (TenantDomain.getByName("t" + tenantId)).
CREATE TABLE tenant (
  tenantId INTEGER PRIMARY KEY,
  login TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('User', 'Organization')),
  createdAt INTEGER NOT NULL
);
