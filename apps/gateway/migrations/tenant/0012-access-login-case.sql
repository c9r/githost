-- Tenant aspect "tenant" v12: a collaborator's login is kept lowercased, as logins are everywhere
-- else here. A `member` event carries the login as the caller spelled it, and access was keyed by
-- it as written, so removing "alice" left a grant to "Alice" in place (every read matches
-- lower(login) and could find either). Each repository and lowercased login keeps its newest row
-- by seq, and the repositories that had two are rechecked (a `repo` job), so their readers and
-- people's home views follow.
INSERT INTO jobs (kind, arg)
  SELECT DISTINCT 'repo', CAST(a.rid AS TEXT) FROM access a
   WHERE EXISTS (SELECT 1 FROM access b WHERE b.rid = a.rid AND lower(b.login) = lower(a.login) AND b.login <> a.login)
  ON CONFLICT (kind, arg) DO UPDATE SET after = '';
DELETE FROM access WHERE EXISTS (
  SELECT 1 FROM access b
   WHERE b.rid = access.rid AND lower(b.login) = lower(access.login) AND b.login <> access.login
     AND (b.seq > access.seq OR (b.seq = access.seq AND b.login > access.login))
);
UPDATE access SET login = lower(login) WHERE login <> lower(login);
