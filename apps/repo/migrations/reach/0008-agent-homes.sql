-- The homes of agents this Tenant holds no account row for (another owner's agents it grants): an
-- agent's home is its owner's Tenant, which the directory's id blocks say. Read once, when the agent
-- is first granted here, so its grants reach its home's views like anyone's. Ownership of an id
-- block never changes, so a row never goes stale.
CREATE TABLE agent_homes (
  account_id INTEGER PRIMARY KEY,
  home_id INTEGER NOT NULL
);
