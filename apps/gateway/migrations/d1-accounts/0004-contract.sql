-- v0.3.0 contracts (program reads.md "Tenants", step 4): the Registry stops mirroring direct
-- grants (every reader asks a tenant since 4b) and private repositories' search facts (their
-- tenants search them since the facts expand). Rerunnable.
DROP TABLE IF EXISTS grants;
