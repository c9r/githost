-- Since when each account above an agent of this Tenant's has been above it, as JSON pairs [id, ms]
-- (lib's chain-since.ts), kept from its account/chain events: whoever adopted it, or was handed it,
-- reads its messages from then on. No row until its chain first changes: everyone above it has been
-- there since it was made.
CREATE TABLE account_chain_since (
  account_id INTEGER PRIMARY KEY,
  since TEXT NOT NULL
);
