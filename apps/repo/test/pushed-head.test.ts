// A push to a pull's head branch, through the one door for ref writes (RefsOps.apply): the open
// pulls it heads get a new revision in the push's transaction (approvals dismissed where the base's
// rule says so), and one pulls/outdate message then reads the pushed paths and outdates the review
// comments written before the push on them: one engine read for a fast-forward, two for a rewrite,
// none for a created branch, and every earlier comment when the read keeps failing.
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeActions,
  Granted,
} from "@githost/engine/contract";
import { JOB_ID } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as ProtectionSql from "../src/protection/protection-sql.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsActor from "../src/pulls/pulls-actor.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Issues from "../src/issues/issues.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { recorded } from "../src/repo/acting.ts";

const A = "a".repeat(40);
const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);

const push: Refs.Write = {
  act: actOf(AGENT, OWNER),
  reason: "push",
  session: null,
};

/** Main at A and `topic` at H1, with an open pull from topic onto main. */
function world(access: Repo.ContextAccess): number {
  const { sql } = access.context;
  sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
  sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/topic', ?)", H1);
  return PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Topic",
        head: { ref: "topic", oid: H1, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

let nextComment = 1;

/** A line comment by PERSON on `path`, written at `at` against `commit`. */
function comment(
  access: Repo.ContextAccess,
  number: number,
  path: string,
  commit: string,
  at: number,
): number {
  const commentId = nextComment++;
  PullsSql.insertReviewComment(access.context.sql, {
    commentId,
    number,
    reviewId: null,
    author: { accountId: PERSON, ownerId: null },
    authorRelation: "collaborator",
    body: "nit",
    path,
    line: 3,
    side: "RIGHT",
    startLine: null,
    startSide: null,
    commitOid: commit,
    diffHunk: "@@ -1,3 +1,3 @@",
    inReplyTo: null,
    at,
    reach: null,
  });
  return commentId;
}

/** Which of `ids` still have a line (not outdated). */
function current(access: Repo.ContextAccess, ids: readonly number[]): number[] {
  return ids.filter(
    (id) =>
      access.context.sql
        .exec<{ line: number | null }>(
          "SELECT line FROM review_comments WHERE comment_id = ?",
          id,
        )
        .one().line !== null,
  );
}

function move(
  access: Repo.ContextAccess,
  old: string,
  next: string,
  forced: boolean,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    const [r] = RefsOps.apply(
      access,
      [{ name: "refs/heads/topic", old, new: next, forced }],
      push,
      now,
      true,
    );
    expect(r?.ok).toBe(true);
  });
}

/** The queued pulls/outdate messages' payloads, in order. */
function outdates(access: Repo.ContextAccess): PullsActor.OutdateMessage[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'pulls/outdate' ORDER BY messageId",
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as PullsActor.OutdateMessage);
}

interface PathsCall {
  readonly ours: string;
  readonly theirs: string;
}

/**
 * An engine answering mergeability's `paths` from `changed` (keyed "ours..theirs"), recording each
 * call; `fail` makes every call refuse.
 */
function pathsEngine(
  changed: ReadonlyMap<string, readonly string[]>,
  calls: PathsCall[],
  fail = false,
): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      if (action !== "mergeability")
        return Promise.reject(new Error("unexpected engine call: " + action));
      const ours = String(params["ours"]);
      const theirs = String(params["theirs"]);
      calls.push({ ours, theirs });
      if (fail)
        return Promise.resolve({ ok: false, status: 503, message: "down" });
      const answer: CodeActions["mergeability"]["answer"] = {
        paths: {
          paths: [...(changed.get(ours + ".." + theirs) ?? [])],
          truncated: false,
        },
      };
      // This fake answers mergeability only: the caller's T is its answer.
      return Promise.resolve({ ok: true, value: answer } as Engine.Answer<T>);
    },
  };
}

/** Run one queued outdate with `engine` as the engine port. */
async function receive(
  access: Repo.ContextAccess,
  message: PullsActor.OutdateMessage,
  engine: Engine.Port,
): Promise<void> {
  await PullsActor.receive(
    {
      context: {
        ...access.context,
        ports: { ...access.context.ports, engine },
      },
    },
    message,
  );
}

describe("a push to a pull's head", () => {
  it("moves the pull in the push's transaction, and outdates only earlier comments on pushed paths", async () => {
    const out = await withCollab(async (access) => {
      const n = world(access);
      const onA = comment(access, n, "a.txt", H1, T0 + 1);
      const onB = comment(access, n, "b.txt", H1, T0 + 1);
      move(access, H1, H2, false, T0 + 10);
      const row = PullsSql.selectRow(access.context.sql, n);
      const queued = outdates(access);
      // Written against the new head before the outdate ran: it stays.
      const late = comment(access, n, "a.txt", H2, T0 + 20);
      const calls: PathsCall[] = [];
      const [first] = queued;
      if (first !== undefined)
        await receive(
          access,
          first,
          pathsEngine(new Map([[H1 + ".." + H2, ["a.txt"]]]), calls),
        );
      return {
        n,
        head: row?.headOid,
        revision: row?.revision,
        queued,
        calls,
        current: current(access, [onA, onB, late]),
        expected: [onB, late],
        events: eventTypes(access),
      };
    });
    expect(out.head).toBe(H2);
    expect(out.revision).toBe(2);
    expect(out.events).toContain("pulls.synchronized");
    expect(out.queued).toEqual([
      {
        type: "pulls/outdate",
        numbers: [out.n],
        before: H1,
        after: H2,
        forced: false,
        at: T0 + 10,
        tries: 0,
      },
    ]);
    expect(out.calls).toEqual([{ ours: H1, theirs: H2 }]);
    expect(out.current).toEqual(out.expected);
  });

  it("a rewrite reads both sides; a created branch outdates every earlier comment; a delete moves nothing", async () => {
    const out = await withCollab(async (access) => {
      const n = world(access);
      const onB = comment(access, n, "b.txt", H1, T0 + 1);
      const onC = comment(access, n, "c.txt", H1, T0 + 1);
      const onD = comment(access, n, "d.txt", H1, T0 + 1);
      // A rewrite: H3 changes c.txt since its base with H1, and drops H1's change to b.txt.
      move(access, H1, H3, true, T0 + 10);
      const calls: PathsCall[] = [];
      const changed = new Map([
        [H1 + ".." + H3, ["c.txt"]],
        [H3 + ".." + H1, ["b.txt"]],
      ]);
      for (const m of outdates(access))
        await receive(access, m, pathsEngine(changed, calls));
      const afterRewrite = current(access, [onB, onC, onD]);
      access.context.sql.exec("DELETE FROM actor_queue");
      // Deleted: the pull keeps its head and nothing is queued.
      move(access, H3, ZERO_OID, false, T0 + 20);
      const afterDelete = {
        head: PullsSql.selectRow(access.context.sql, n)?.headOid,
        queued: outdates(access).length,
      };
      // Created again at H2: there's no before to diff, so every earlier comment is outdated.
      move(access, ZERO_OID, H2, false, T0 + 30);
      const created = outdates(access);
      const createdCalls: PathsCall[] = [];
      for (const m of created)
        await receive(access, m, pathsEngine(new Map(), createdCalls));
      return {
        calls,
        afterRewrite,
        expectedRewrite: [onD],
        afterDelete,
        createdHead: PullsSql.selectRow(access.context.sql, n)?.headOid,
        createdCalls,
        afterCreate: current(access, [onD]),
      };
    });
    expect(out.calls).toEqual([
      { ours: H1, theirs: H3 },
      { ours: H3, theirs: H1 },
    ]);
    expect(out.afterRewrite).toEqual(out.expectedRewrite);
    expect(out.afterDelete).toEqual({ head: H3, queued: 0 });
    expect(out.createdHead).toBe(H2);
    expect(out.createdCalls).toEqual([]);
    expect(out.afterCreate).toEqual([]);
  });

  it("dismisses approvals where the base's rule dismisses stale ones, and a failing read retries then outdates all", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const n = world(access);
      ProtectionSql.put(
        sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: {
            count: 1,
            dismissStale: true,
            lastPush: false,
            codeOwners: false,
          },
          checks: null,
          mergeQueue: null,
        },
        OWNER,
        T0,
      );
      PullsSql.insertReview(sql, {
        reviewId: 900,
        number: n,
        author: { accountId: PERSON, ownerId: null },
        authorRelation: "collaborator",
        state: "APPROVED",
        body: "",
        revision: 1,
        commitOid: H1,
        teams: [],
        act: actOf(PERSON),
        delegatedBy: [],
        at: T0 + 1,
        reach: null,
      });
      const onA = comment(access, n, "a.txt", H1, T0 + 1);
      move(access, H1, H2, false, T0 + 10);
      const state = sql
        .exec<{ state: string }>(
          "SELECT state FROM reviews WHERE review_id = 900",
        )
        .one().state;
      // Each failed read queues the next try 30 s on; the last outdates every earlier comment.
      const calls: PathsCall[] = [];
      const tries: number[] = [];
      for (let i = 0; i < PullsActor.OUTDATE_TRIES; i++) {
        const [m] = outdates(access);
        if (m === undefined) break;
        tries.push(m.tries);
        sql.exec("DELETE FROM actor_queue WHERE type = 'pulls/outdate'");
        await receive(access, m, pathsEngine(new Map(), calls, true));
      }
      return {
        state,
        tries,
        left: outdates(access).length,
        current: current(access, [onA]),
      };
    });
    expect(out.state).toBe("DISMISSED");
    expect(out.tries).toEqual([0, 1, 2, 3, 4]);
    expect(out.left).toBe(0);
    expect(out.current).toEqual([]);
  });

  it("keeps a workflow job's people on the pull it opens and the revision it pushes, and the gate weighs them", async () => {
    // P pushed the commit the run is for; Q ran it again.
    const P = PERSON;
    const Q = OTHER;
    const runPeople = [P, Q];
    const job: Issues.Acting = {
      actor: { accountId: JOB_ID, ownerId: null },
      role: "write",
      relation: "none",
      chain: [],
      countsAs: null,
      refs: null,
      runPeople,
    };
    const approve = (
      access: Repo.ContextAccess,
      number: number,
      reviewer: number,
      revision: number,
    ): void =>
      PullsSql.insertReview(access.context.sql, {
        reviewId: 1000 + reviewer * 10 + revision + number * 1000,
        number,
        author: { accountId: reviewer, ownerId: null },
        authorRelation: "collaborator",
        state: "APPROVED",
        body: "",
        revision,
        commitOid: revision === 1 ? H1 : H2,
        teams: [],
        chain: [],
        countsAs: null,
        refs: [],
        delegatedBy: [],
        at: T0 + revision,
        reach: null,
      });
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const who = { acting: null, bypass: false };
      const rule = (lastPush: boolean) =>
        ProtectionSql.put(
          sql,
          "main",
          {
            ...Protection.MIGRATED,
            reviews: {
              count: 1,
              dismissStale: false,
              lastPush,
              codeOwners: false,
            },
            checks: null,
            mergeQueue: null,
          },
          OWNER,
          T0,
        );
      rule(false);
      // The job opens one pull; the people its run acts for approve it, and so does the owner.
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/bot', ?)", H3);
      const opened = PullsOps.openPull(
        access,
        job,
        {
          create: {
            title: "Bump",
            head: { ref: "bot", oid: H3, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      approve(access, opened, P, 1);
      approve(access, opened, Q, 1);
      const byTheRun = MergeOps.gate(access, who, opened).approvals;
      approve(access, opened, OWNER, 1);
      const withOwner = MergeOps.gate(access, who, opened).approvals;
      // Someone else's pull, whose head the job pushes: with the last push held to it, its people
      // don't approve it either.
      rule(true);
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/topic', ?)",
        H1,
      );
      const theirs = PullsOps.openPull(
        access,
        acting(AGENT, "write", OWNER),
        {
          create: {
            title: "Topic",
            head: { ref: "topic", oid: H1, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      access.context.storage.transactionSync(() => {
        const [r] = RefsOps.apply(
          access,
          [{ name: "refs/heads/topic", old: H1, new: H2, forced: false }],
          T0 + 5,
          true,
        );
        expect(r?.ok).toBe(true);
      });
      approve(access, theirs, P, 2);
      approve(access, theirs, Q, 2);
      const pushedByTheRun = MergeOps.gate(access, who, theirs).approvals;
      approve(access, theirs, OWNER, 2);
      return {
        opened: PullsSql.selectRow(sql, opened)?.runPeople,
        openedBy: PullsSql.selectPusher(sql, opened, 1),
        pushedBy: PullsSql.selectPusher(sql, theirs, 2),
        byTheRun,
        withOwner,
        pushedByTheRun,
        pushedWithOwner: MergeOps.gate(access, who, theirs).approvals,
      };
    });
    expect(out.opened).toBe(JSON.stringify(runPeople));
    expect(out.openedBy).toEqual({
      accountId: JOB_ID,
      countsAs: null,
      runPeople,
    });
    expect(out.pushedBy).toEqual({
      accountId: null,
      countsAs: null,
      runPeople,
    });
    expect(out.byTheRun).toEqual([]);
    expect(out.withOwner).toEqual([OWNER]);
    expect(out.pushedByTheRun).toEqual([]);
    expect(out.pushedWithOwner).toEqual([OWNER]);
  });
});
