-- The agents one account made, by id: an agent's creator is its chain's first link. What a lead's
-- own agents are listed from (the status aspect's latest read), a page at a time.
CREATE INDEX accounts_creator ON accounts (json_extract(chain, '$[0]'), account_id)
  WHERE chain IS NOT NULL;
