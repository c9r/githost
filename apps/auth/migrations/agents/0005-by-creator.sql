-- An owner's agents by their creator, in name order: GET /agents?creator= pages a creator's own.
CREATE INDEX OwnedAgentByCreator ON OwnedAgent (creatorId, nameLc) WHERE retiredAt IS NULL AND made = 1;
