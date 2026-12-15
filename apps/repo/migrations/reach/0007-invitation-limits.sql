-- Reach, version 7: a repository invitation's narrowing (main's `ref_patterns` and `paths`), which
-- the grant takes on accepting. JSON lists of patterns; null for every ref, every path, and for an
-- org invitation.
ALTER TABLE invitations ADD COLUMN refs TEXT;
ALTER TABLE invitations ADD COLUMN paths TEXT;
