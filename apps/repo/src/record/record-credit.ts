// Who an issue or comment file's commit is credited to: whoever githost saw push it here (provenance's
// commit_pushes, the first push, followed through the rewrites githost made), never the commit's
// author line, which anyone can write. The author line is kept beside the pusher as `claimed` where it
// names someone else, so a commit that honestly carries another's authorship (an import, a rebase)
// still says whose words they were, under the name of who brought them. A commit githost saw no push
// of (a fork's, merged as it was) is nobody's githost knows: no account, and its author line a claim.
// A CI job's push is its bot's (directory's builtinBot), as any pusher's is theirs. A push recorded
// without an account (before jobs had one) was seen, so it isn't called nobody's: it's credited to no
// account, under the commit's own name, unless that name is an account's, which is then a claim too.
//
// Read from this Domain's SQL in the pass's own transaction: no subrequests. One seek of
// commit_pushes' primary key a commit, and one more a rewrite followed (at most MAX_ORIGINS).
import type { SqlStorage } from "@cloudflare/workers-types";
import { builtinBot } from "@githost/directory/read";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as RecordPeople from "./record-people.ts";
import type * as Record_ from "./record.ts";

/** Rewrites followed to a commit's original: a rebase of a rebase, and one more (as record-events). */
const MAX_ORIGINS = 3;

/** What a file's account is shown as when githost saw no push of its commit (GitHub's own word). */
const NOBODY_NAME = "ghost";

/** A commit as the engine names one: its sha and its author line. */
interface Authored {
  readonly sha: string;
  readonly author: RecordPeople.GitAuthor;
}

/** Credit a commit to its pusher. */
type Credit = (c: Authored) => Record_.Who;

/**
 * The pushes behind `shas` (one with no account has a null `agentId`), each followed through githost's rewrites to the one that brought its
 * words: one statement, and one more for each level of rewrite (at most MAX_ORIGINS).
 */
function pushesOf(
  sql: SqlStorage,
  shas: readonly string[],
): (sha: string) => ProvenanceSql.CommitPush | undefined {
  const rows = new Map(ProvenanceSql.selectCommitPushes(sql, shas));
  for (let i = 0; i < MAX_ORIGINS; i++) {
    const more = [...rows.values()].flatMap((r) =>
      r.origin === null || rows.has(r.origin) ? [] : [r.origin],
    );
    if (more.length === 0) break;
    for (const [oid, r] of ProvenanceSql.selectCommitPushes(sql, more))
      rows.set(oid, r);
  }
  return (sha) => {
    let row = rows.get(sha);
    // A rewrite's row is the rewriter's; its original's, when kept, is whose words they are. Past
    // MAX_ORIGINS, or an original githost didn't see pushed, the rewriter brought them.
    for (let i = 0; i < MAX_ORIGINS && row?.origin != null; i++) {
      const was = rows.get(row.origin);
      if (was === undefined || was.agentId === null) break;
      row = was;
    }
    return row;
  };
}

/**
 * Credit for the commits `shas`, read once: the pusher by account (and owner, for an agent) and the
 * login it pushed as; the author line as `claimed` where its email names another account, or no
 * account under a name that isn't the pusher's login. `people` maps author lines to the accounts
 * their emails name, for the claim only.
 */
function creditor(
  sql: SqlStorage,
  people: Pick<RecordPeople.People, "who">,
  shas: readonly string[],
): Credit {
  const pushOf = pushesOf(sql, shas);
  return (c) => {
    const claim = people.who(c.author);
    const claimed = { name: c.author.name, accountId: claim.accountId };
    const push = pushOf(c.sha);
    if (push === undefined || push.agentId === null)
      return push !== undefined && claim.accountId === null
        ? { accountId: null, name: c.author.name }
        : { accountId: null, name: NOBODY_NAME, claimed };
    // A row from before logins were kept names no login: then only the email can say it's theirs.
    const login = push.act.login ?? builtinBot(push.agentId)?.login ?? null;
    const theirs =
      claim.accountId === push.agentId ||
      (claim.accountId === null &&
        login !== null &&
        c.author.name.trim().toLowerCase() === login.toLowerCase());
    return {
      accountId: push.agentId,
      name: theirs ? c.author.name : (login ?? c.author.name),
      ...(push.ownerId === null ? {} : { ownerId: push.ownerId }),
      ...(theirs ? {} : { claimed }),
    };
  };
}

export type { Authored, Credit };
export { creditor, NOBODY_NAME };
