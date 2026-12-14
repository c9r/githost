-- Tenant aspect "tenant" v18: where an org's event tracking starts. A tenant made from now on starts
-- at 0, so every one of its org's events from seq 1 must arrive (src/tenant.ts orgApplied). One that
-- already held anything starts at the first org event it sees, as before: its earlier events are
-- long applied, or long lost.
INSERT OR IGNORE INTO tenant_meta (k, v)
SELECT 'org_first_seen', '1'
WHERE EXISTS (SELECT 1 FROM accounts) OR EXISTS (SELECT 1 FROM repos) OR EXISTS (SELECT 1 FROM org_members);
