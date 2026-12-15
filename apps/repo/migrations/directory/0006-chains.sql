-- An agent's chain (Ingest's account/chain, from auth's tree): its creator first, up to its person,
-- as a JSON array of ids. Null for a person or an organization, for an agent whose chain hasn't
-- arrived, and for one that arrived unreadable: then only the agent and the home's owners read its
-- pages, and its chain caps nothing it shows.
ALTER TABLE accounts ADD COLUMN chain TEXT;
