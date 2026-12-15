-- A received repository invitation's limits, as the inviting Tenant sent them: JSON lists of ref
-- and path patterns, null for every one (and always null for an org invitation).
ALTER TABLE received_invitations ADD COLUMN refs TEXT;
ALTER TABLE received_invitations ADD COLUMN paths TEXT;
