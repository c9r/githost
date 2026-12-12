-- Account aspect "account" v5: a Bot's owner's type (User, Organization, or Bot under V2), kept
-- with its owner login so `agent_owner` is {login, type} everywhere (API.md). Written at create
-- from the Registry's row for the owner; a Bot made before this has NULL until its alarm fills it
-- with owner_id (backfillOwner: one D1 lookup, once, never on a request).
ALTER TABLE account ADD COLUMN owner_type TEXT;
