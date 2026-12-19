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
import * as CiOps from "../src/ci/ci-ops.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as Rules from "./fixtures/rules.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsActor from "../src/pulls/pulls-actor.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Issues from "../src/issues/issues.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  ALL_WRITE,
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
const H4 = "4".repeat(40);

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

/** PERSON comments on an issue on `topic`: what CommitsOps does with a commit its route checked. */
function say(
  access: Repo.ContextAccess,
  old: string,
  next: string,
  now: number,
): void {
  const { sql } = access.context;
  access.context.storage.transactionSync(() => {
    const under = ProvenanceSql.standsFor(sql, old) ?? { oid: old, since: 0 };
    const write: Refs.Write = {
      ...push,
      act: actOf(PERSON),
      as: "issue",
      standsFor: { oid: under.oid, since: under.since + 1 },
    };
    const [r] = RefsOps.apply(
      access,
      [{ name: "refs/heads/topic", old, new: next, forced: false }],
      write,
      now,
      true,
    );
    expect(r?.ok).toBe(true);
    ProvenanceSql.recordCommits(
      sql,
      [next],
      write,
      RefsSql.lastLogSeq(sql),
      now,
    );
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
      Rules.put(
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

  it("a comment on the branch moves the head and nothing else: revision, approval, checks and auto-merge stay, until code is pushed", async () => {
    const out = await withCollab(async (plain) => {
      const access = {
        ...plain,
        context: {
          ...plain.context,
          entity: {
            ...plain.context.entity,
            settings: {
              ...plain.context.entity.settings,
              allowAutoMerge: true,
            },
          },
        },
      };
      const { sql } = access.context;
      const n = world(access);
      Rules.put(
        sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: {
            count: 1,
            dismissStale: true,
            lastPush: true,
            codeOwners: false,
          },
          checks: { strict: false, contexts: ["ci/test"], runner: [] },
          mergeQueue: null,
        },
        OWNER,
        T0,
      );
      const post = (oid: string, state: "success" | "pending", at: number) =>
        CiOps.createStatus(
          access,
          acting(AGENT, "write", OWNER),
          oid,
          { state, context: "ci/test" },
          at,
        );
      const look = () => {
        const row = PullsSql.selectRow(sql, n);
        const gate = MergeOps.gate(
          access,
          { acting: null, bypass: false, reviewers: ALL_WRITE },
          n,
        );
        return {
          head: row?.headOid,
          revision: row?.revision,
          code: gate.code,
          approvals: gate.approvals,
          check: gate.requiredChecks[0]?.state,
          state: CiSql.commitStates(sql, [row?.headOid ?? ""])[0]?.state,
          auto: MergeSql.selectAutoMerge(sql, n) !== null,
        };
      };
      post(H1, "pending", T0 + 1);
      MergeOps.enableAutoMerge(
        access,
        acting(AGENT, "write", OWNER),
        n,
        { method: "merge" },
        T0 + 1,
      );
      say(access, H1, H2, T0 + 2);
      // Reviewed on the page as it was before the comment: the code is the code they read.
      PullsOps.submitReview(
        access,
        acting(PERSON, "write"),
        n,
        { event: "APPROVE", body: "", commitOid: H1 },
        T0 + 3,
      );
      say(access, H2, H3, T0 + 4);
      const before = look();
      // CI reports where the code is, and the pull whose head is two comments on hears of it.
      sql.exec("DELETE FROM actor_queue WHERE type = 'merge/auto'");
      MergeSql.clearAttempt(sql, n);
      post(H1, "success", T0 + 5);
      const tried = sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'merge/auto'",
        )
        .one().n;
      const passed = look();
      // Pushed with git: a push, though it changes only an issue's Markdown.
      access.context.storage.transactionSync(() => {
        RefsOps.apply(
          access,
          [
            {
              name: "refs/heads/topic",
              old: H3,
              new: H4,
              forced: false,
              changed: {
                paths: ["issues/ship-it.md"],
                reverted: [],
                oids: null,
                truncated: false,
              },
            },
          ],
          push,
          T0 + 6,
          true,
        );
      });
      return { before, tried, passed, pushed: look() };
    });
    const same = {
      head: H3,
      revision: 1,
      code: { oid: H1, since: 2 },
      approvals: [PERSON],
      auto: true,
    };
    expect(out.before).toEqual({ ...same, check: "pending", state: "pending" });
    expect(out.tried).toBe(1);
    expect(out.passed).toEqual({ ...same, check: "success", state: "success" });
    expect(out.pushed).toMatchObject({
      head: H4,
      revision: 2,
      code: null,
      approvals: [],
      check: "pending",
      state: null,
    });
  });

  it("keeps a workflow job's people on the pull it opens and the revision it pushes, and the gate weighs them", async () => {
    // P pushed the commit the run is for; Q ran it again.
    const P = PERSON;
    const Q = OTHER;
    const runPeople = [Q, P];
    /** What the run's job does: Q's running it again set it off, and P's push that. */
    const jobOf = (access: Repo.ContextAccess): Issues.Acting => {
      const { sql } = access.context;
      const pushed = ActsSql.put(sql, actOf(P));
      return recorded({
        actor: { accountId: JOB_ID, ownerId: null },
        role: "write",
        relation: "none",
        act: {
          ...Acts.nobody,
          accountId: JOB_ID,
          role: "write",
          credential: { ...Acts.nobody.credential, kind: "job", scopes: null },
          job: { runId: 1, jobId: 1 },
          cause: ActsSql.put(sql, actOf(Q, null, { cause: pushed })),
        },
      });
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
        act: actOf(reviewer),
        delegatedBy: [],
        at: T0 + revision,
        reach: null,
      });
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const who = { acting: null, bypass: false, reviewers: ALL_WRITE };
      const rule = (lastPush: boolean) =>
        Rules.put(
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
        jobOf(access),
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
          {
            act: jobOf(access).act,
            reason: "push",
            session: null,
          },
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
        openedBy: PullsSql.selectPusher(sql, opened, 1),
        pushedBy: PullsSql.selectPusher(sql, theirs, 2),
        byTheRun,
        withOwner,
        pushedByTheRun,
        pushedWithOwner: MergeOps.gate(access, who, theirs).approvals,
      };
    });
    expect(out.openedBy).toEqual({
      accountId: null,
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
