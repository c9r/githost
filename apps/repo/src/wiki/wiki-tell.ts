// A repository's row, told to its wiki (wiki.ts): what the wiki follows of it. The wiki asks for it
// before it answers anything (wiki-ops.ts follow), so who reads and writes a wiki is never behind its
// repository. It's told too, after every write of the row (RepoSql's tellWiki, wiki/sync), so a wiki
// nobody asks anything does its own queued work with the payer it has now. Apart from wiki-ops.ts so wiki-http.ts and
// wiki-ops.ts share it.
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import { wikiPort } from "./wiki-port.ts";
import * as Wiki from "./wiki.ts";

/** What its wiki follows of `row`. */
const stateOf = (row: Repo.Val): Wiki.Sync => ({
  parentId: row.repoId,
  version: Number(row.version),
  name: Wiki.wikiName(row.name),
  ownerId: row.ownerId,
  tenantId: row.tenantId,
  visibility: row.visibility,
  state: row.state,
  archived: row.settings.archived,
  hasWiki: row.settings.hasWiki,
});

/** The repository's row as it is now, to its wiki, if it has one. One call, none without a wiki. */
async function tell(context: Repo.Context): Promise<void> {
  const row = RepoSql.select(context.sql);
  if (row === undefined || row.wikiId === null) return;
  await (context.ports.wikis ?? wikiPort(context.env)).sync(
    row.wikiId,
    stateOf(row),
  );
}

/**
 * The repository is being purged: its wiki is to purge itself. The directory is asked which it is when
 * the row doesn't say: a make may have died between the two (wiki-ops.ts make). ≤2 calls.
 */
async function purge(context: Repo.Context): Promise<void> {
  const { repoId } = context.entity;
  const wikiId =
    context.entity.wikiId ?? (await context.ports.directory.wikiOf(repoId));
  if (wikiId === null) return;
  await (context.ports.wikis ?? wikiPort(context.env)).purge(wikiId, repoId);
}

export { purge, stateOf, tell };
