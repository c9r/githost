-- Path grants: a token's folders and files, beside its ref patterns, as a JSON array; null allows
-- every path. They narrow writes only (auth/can.ts pathScopes).
ALTER TABLE tokens ADD COLUMN paths TEXT;
