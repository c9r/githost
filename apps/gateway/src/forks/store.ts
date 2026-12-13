// Forks (code-releases): tables in the Repo DO. Design: program repository,
// projects/code/notebooks/releases-forks.md.

// Frozen: version 1 of the Repo DO's "forks" migrations (repo/schema.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export const FORK_SCHEMA = `
  CREATE TABLE IF NOT EXISTS forks (name TEXT PRIMARY KEY, by TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS pack_holders (key TEXT NOT NULL, repo TEXT NOT NULL, PRIMARY KEY (key, repo));
`;

/**
 * The Repo DO instance holding a network's pack ledger. Repo DOs are named `owner/name`; `@`
 * occurs in no login, so no repository can ever land on a ledger's instance.
 */
export const ledgerName = (network: string) => `@network/${network}`;
