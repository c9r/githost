// A repository's row, told to its wiki (wiki.ts): what the wiki follows of it. Queued after every
// write of the row (RepoSql's tellWiki, wiki/sync), and told before the answer where the change
// narrows who reads it (made private or internal, deleted) or archives it, so the wiki stops being
// read and written as before by the time the person is told it's done (rev-auth on program#395).
// Apart from wiki-ops.ts so repo-ops.ts can call it without importing the aspect's ops.
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import { wikiPort } from "./wiki-port.ts";
import * as Wiki from "./wiki.ts";

/** The repository's row as it is now, to its wiki, if it has one. One call, none without a wiki. */
async function tell(context: Repo.Context): Promise<void> {
  const row = RepoSql.select(context.sql);
  if (row === undefined || row.wikiId === null) return;
  await (context.ports.wikis ?? wikiPort(context.env)).sync(row.wikiId, {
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
}

/**
 * After a change that narrows who reads the repository, or archives it, committed: its wiki told before the answer.
 * The queued wiki/sync stays as the retry; a tell that fails answers 503, never "done" while the
 * wiki may still be read as before. One call, none without a wiki.
 */
async function tellBeforeAnswer(context: Repo.Context): Promise<void> {
  try {
    await tell(context);
  } catch (error) {
    console.error(
      `wiki tell r${String(context.entity.repoId)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "made, but its wiki hasn't heard yet: it will within seconds; ask again to be sure",
      retryAfter: 5,
    });
  }
}

export { tell, tellBeforeAnswer };
