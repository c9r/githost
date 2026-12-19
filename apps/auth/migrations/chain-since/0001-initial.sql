-- Since when each account above this agent has been above it, as JSON pairs [id, ms] (lib's
-- chain-since.ts): whoever adopted it, or was handed it, reads its transcripts and briefs from then on.
-- No row until it first moves: everyone above it has been there since it was made.
CREATE TABLE ChainSince (
  accountId INTEGER PRIMARY KEY,
  since TEXT NOT NULL
);
