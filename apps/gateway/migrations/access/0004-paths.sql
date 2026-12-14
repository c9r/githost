-- Path grants: a collaborator's (and an invitation's) folders and files, beside its ref patterns, as
-- a JSON array; null grants every path. They narrow writes only (auth/can.ts pathScopes).
ALTER TABLE collaborators ADD COLUMN paths TEXT;
ALTER TABLE repo_invitations ADD COLUMN paths TEXT;
