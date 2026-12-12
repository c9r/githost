-- Registry aspect "registry" v5: the sign-in settings and identities are mirrored to DB_ACCOUNTS
-- (REGISTRY_MIRROR; migrations/d1-accounts/0004-signin.sql), so GET /api/instance and
-- /api/me/identities read D1, never this object (program reads.md, "No request reads a
-- singleton"). Invites stay here: an administrator's, read with their writes.
-- The mirror's triggers are made after the migrations (src/mirror.ts), so these rows are queued
-- here: identities, then settings, and last a `mirrored` marker. The outbox drains in order, so
-- once D1 has the marker it has every row from before this migration (src/registry-client.ts
-- reads the Registry until it does).
INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'SignInIdentity', json_array(provider, issuer, subject) FROM SignInIdentity;
INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'SignInSetting', json_array(key) FROM SignInSetting WHERE key != 'mirrored';
INSERT INTO SignInSetting (key, value) VALUES ('mirrored', 'true') ON CONFLICT (key) DO NOTHING;
INSERT OR IGNORE INTO mirror_outbox (tbl, k) VALUES ('SignInSetting', json_array('mirrored'));
