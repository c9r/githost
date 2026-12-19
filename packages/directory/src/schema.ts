// The directory's and the fact stores' migrations, by file name, as wrangler records them in
// d1_migrations (migrations/<database>/). The schema guard (d1.ts `write`) compares the count; a
// test keeps these lists equal to the folders.

export const DIRECTORY_MIGRATIONS = [
  "0001-directory.sql",
  "0002-agents.sql",
  "0003-join-keys.sql",
  "0004-deleted-by.sql",
  "0005-site-admins.sql",
  "0006-repo-counts.sql",
  "0007-agent-facts.sql",
  "0008-agent-reach.sql",
  "0009-agent-maker.sql",
  "0010-projects.sql",
  "0011-project-facts.sql",
  "0012-agent-placeholder.sql",
  "0013-project-templates.sql",
  "0014-wikis.sql",
  "0015-agent-ids-int.sql",
  "0016-org-owners.sql",
  "0017-project-list-orders.sql",
  "0018-project-counts.sql",
] as const;
export const FACTS_MIGRATIONS = [
  "0001-facts.sql",
  "0002-ranking.sql",
  "0003-column-vocab.sql",
  "0004-entry.sql",
] as const;
