// Forks (code-releases): tables in the Repo DO. Design: program repository,
// projects/code/notebooks/releases-forks.md.

export const FORK_SCHEMA = `
  CREATE TABLE IF NOT EXISTS forks (name TEXT PRIMARY KEY, by TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS pack_holders (key TEXT NOT NULL, repo TEXT NOT NULL, PRIMARY KEY (key, repo));
`;

/**
 * The Repo DO instance holding a network's pack ledger. Repo DOs are named `owner/name`; `@`
 * occurs in no login, so no repository can ever land on a ledger's instance.
 */
export const ledgerName = (network: string) => `@network/${network}`;
