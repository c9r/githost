-- Tenant aspect "tenant" v7 (the v0.3.0 facts contract, program reads.md "Tenants" step 4): the
-- directory keeps search facts for public repositories only. A tenant with private repositories
-- from before tells the Registry to forget theirs, a page at a time from its alarm
-- (Tenant.forgetPrivate), once its own descriptions are filled (v5's `facts_after` is gone).
INSERT INTO tenant_meta (k, v) SELECT 'private_after', '0' WHERE EXISTS (SELECT 1 FROM repos WHERE deleted = 0 AND visibility IS NOT 'public') ON CONFLICT (k) DO NOTHING;
