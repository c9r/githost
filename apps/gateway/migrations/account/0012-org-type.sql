-- Account aspect "account" v12: the account's type in the identity its events carry
-- (events/emit.ts orgIdentity), so a tenant tells an org's own events from a person's without
-- waiting for the org's account row (src/tenant.ts orgApplied).
INSERT OR IGNORE INTO meta (k, v)
SELECT 'org_type', type FROM account WHERE EXISTS (SELECT 1 FROM meta WHERE k = 'org_login') LIMIT 1;
