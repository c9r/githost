// Acts as can() would make them, for tests that write without asking it.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ActsSql from "../../src/acts/acts-sql.ts";
import * as Acts from "../../src/acts/acts.ts";
import type * as Events from "../../src/events/events.ts";
import type * as Repo from "../../src/repo/repo.ts";

/** The act of `who`, a writer with a whole credential unless `over` says; nobody's for null. */
const actBy = (
  who: Repo.Actor | null,
  over: Partial<Acts.Def> = {},
): Acts.Def =>
  who === null
    ? { ...Acts.nobody, ...over }
    : {
        ...Acts.nobody,
        accountId: who.accountId,
        ownerId: who.ownerId,
        chain: who.ownerId === null ? [] : [who.ownerId],
        role: "write",
        credential: {
          kind: who.ownerId === null ? "signed-in" : "session",
          id: null,
          scopes: null,
          refs: [],
          paths: [],
        },
        ...over,
      };

/** actBy for an account by its id, and its owner's when it's an agent. */
const actOf = (
  accountId: Repo.AccountId,
  ownerId: Repo.AccountId | null = null,
  over: Partial<Acts.Def> = {},
): Acts.Def => actBy({ accountId, ownerId }, over);

/** Who an event is by, for what hears it: an act recorded in `sql` that stands as `standing`. */
const byOf = (
  sql: SqlStorage,
  standing: Events.Standing = "writer",
  who: Repo.Actor = { accountId: 11, ownerId: null },
): Events.By => {
  const act = actBy(who);
  return {
    act: ActsSql.put(sql, {
      ...act,
      role: standing === "stranger" ? "read" : "write",
      hook: standing === "mod" ? "labels" : null,
      credential:
        standing === "limited"
          ? { ...act.credential, scopes: { issues: "write" } }
          : act.credential,
    }),
  };
};

export { actBy, actOf, byOf };
