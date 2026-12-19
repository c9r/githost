// The merge queue over real DO SQL, with a fake MergePath: entering (ALLGREEN only, jumps for
// bypassers), groups built one at a time on the group ahead, landing re-judged on the enqueuer's
// grants, removals with GitHub's reasons, base moves, head moves, and every change arming the
// base's next deadline.
import * as ActsSql from "../src/acts/acts-sql.ts";
import type * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import * as AgentWorkOps from "../src/agent-work/agent-work-ops.ts";
import * as CiOps from "../src/ci/ci-ops.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as CiPlansSql from "../src/ci/ci-plans-sql.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeActor from "../src/merge/merge-actor.ts";
import * as MergeQueueActor from "../src/merge-queue/merge-queue-actor.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import type * as Path from "../src/merge-queue/merge-queue-path.ts";
import * as MergeQueueSql from "../src/merge-queue/merge-queue-sql.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as Rules from "./fixtures/rules.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { parseEvent } from "../src/tenant/ingest/ingest-ops.ts";
import type * as Reviews from "../src/tenant/reviews/reviews.ts";
import {
  ALL_WRITE,
  AGENT,
  OWNER,
  T0,
  acting,
  eventTypes,
  queued,
  OTHER,
  PERSON,
  thrown,
  withAct,
  withCollab,
} from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const G1 = "1".repeat(40);
const G2 = "2".repeat(40);

const config: Protection.QueueConfig = {
  timeout: 60,
  grouping: "ALLGREEN",
  maxBuild: 5,
  maxMerge: 5,
  minMerge: 1,
  minWait: 0,
  method: "SQUASH",
};

function protect(
  access: Repo.ContextAccess,
  queue: Protection.QueueConfig | null,
  contexts: readonly string[] = [],
  more: Partial<Protection.Rule> = {},
): void {
  Rules.put(
    access.context.sql,
    "main",
    {
      ...Protection.MIGRATED,
      reviews: null,
      checks:
        contexts.length === 0 ? null : { strict: false, contexts, runner: [] },
      mergeQueue: queue,
      ...more,
    },
    OWNER,
    T0,
  );
}

/** ci/test passing at each pull head, so the pull's own required checks let it into the queue. */
function passing(access: Repo.ContextAccess, ...heads: string[]): void {
  for (const head of heads)
    CiOps.createStatus(
      access,
      acting(AGENT, "write", OWNER),
      head,
      { state: "success", context: "ci/test" },
      T0,
    );
}

/** A pull from `head` onto main, with a mergeability check recorded so the gate reads it checked. */
function open(access: Repo.ContextAccess, ref: string, head: string): number {
  const n = PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Change " + ref,
        head: { ref, oid: head, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
  const clean = {
    state: "clean" as const,
    reason: null,
    conflicts: [],
    conflictCount: 0,
  };
  MergeSql.putCheck(access.context.sql, n, {
    head,
    tip: A,
    methods: { merge: clean, squash: clean, rebase: clean },
    owners: null,
    at: T0,
  });
  return n;
}

function world(access: Repo.ContextAccess): void {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
    A,
  );
}

const owner: MergeQueueOps.Enterer = {
  acting: acting(OWNER, "admin"),
  bypass: false,
  reviewers: ALL_WRITE,
};
const bypasser: MergeQueueOps.Enterer = {
  acting: acting(OWNER, "admin"),
  bypass: true,
  reviewers: ALL_WRITE,
};
/** MergePath's prepare letting the owner land, as can() answered them. */
const LANDS: Path.LandVerdict = {
  ok: true,
  acting: acting(OWNER, "admin"),
  bypass: false,
  reviewers: ALL_WRITE,
};

interface FakeCalls {
  groups: Path.GroupAsk[];
  lands: Path.LandAsk[];
  refs: Path.RefWrite[];
  /** The login each writeRefs named for the ref log. */
  logins: (string | null)[];
}

/** A MergePath answering groups in turn from `groups`, and landings with `verdict`. */
function fakePath(
  groups: Path.GroupAnswer[],
  verdict: Path.LandVerdict,
  calls: FakeCalls,
): Path.Path {
  return {
    group: (_a, ask) => {
      calls.groups.push(ask);
      const next = groups.shift();
      return next === undefined
        ? Promise.reject(new Error("no more groups"))
        : Promise.resolve(next);
    },
    prepareLand: (_a, ask) => {
      calls.lands.push(ask);
      return Promise.resolve(verdict);
    },
    forgetLand: () => undefined,
    applyLand: (access, ask) => {
      access.context.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = ?",
        ask.groupHead,
        "refs/heads/" + ask.base,
      );
      PullsSql.update(access.context.sql, {
        number: ask.number,
        merged: {
          at: T0,
          by: ask.enqueuer,
          oid: ask.groupHead,
          method: ask.method,
        },
      });
      return "ok";
    },
    writeRefs: (_a, writes, act) => {
      calls.refs.push(...writes);
      calls.logins.push(act.login);
    },
  };
}

/** The act that entered pull `number` in the queue. */
function entryAct(
  access: Repo.ContextAccess,
  number: number,
): Acts.Val | undefined {
  const { sql } = access.context;
  const entry = MergeQueueSql.selectEntry(sql, number);
  return entry?.by;
}

/** The pull's last removed_from_merge_queue timeline item: its code and detail. */
function removalOf(
  access: Repo.ContextAccess,
  number: number,
): { readonly code: unknown; readonly detail: unknown } {
  const row = access.context.sql
    .exec<{ data: string }>(
      "SELECT data FROM issue_events WHERE number = ? AND event = 'removed_from_merge_queue' " +
        "ORDER BY event_id DESC LIMIT 1",
      number,
    )
    .toArray()[0];
  const data: unknown = row === undefined ? null : JSON.parse(row.data);
  return typeof data === "object" && data !== null
    ? { code: Reflect.get(data, "code"), detail: Reflect.get(data, "detail") }
    : { code: null, detail: null };
}

/** Run the queue's due build and land messages in order (what the drain would do), `rounds` times. */
/**
 * Pull `number`'s entry as the payer's Tenant last heard it (its latest review/upsert): what the
 * Tenant's lists show of its queue entry and its merge.
 */
function lastSent(access: Repo.ContextAccess, number: number): Reviews.Entry {
  let last: Reviews.Entry | undefined;
  for (const row of access.context.sql
    .exec<{ event: string }>("SELECT event FROM replication_out ORDER BY seq")
    .toArray()) {
    const e = parseEvent(JSON.parse(row.event));
    if (e?.type === "review/upsert" && e.entry.number === number)
      last = e.entry;
  }
  if (last === undefined)
    throw new Error("no entry sent for #" + String(number));
  return last;
}

async function drain(
  access: Repo.ContextAccess,
  path: Path.Path,
  rounds = 6,
): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    const rows = access.context.sql
      .exec<{ messageId: number; payload: string }>(
        "SELECT messageId, payload FROM actor_queue WHERE type IN ('merge-queue/build', 'merge-queue/land') ORDER BY messageId LIMIT 1",
      )
      .toArray();
    const row = rows[0];
    if (row === undefined) return;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.messageId,
    );
    const message: unknown = JSON.parse(row.payload);
    await MergeQueueActor.receiveWith(
      path,
      access,
      message as MergeQueueActor.Message,
    );
  }
}

describe("merge queue: entering", () => {
  it("refuses a base without a queue, a HEADGREEN queue plainly, and a jump by someone who can't bypass", async () => {
    const out = await withCollab((access) => {
      world(access);
      const n = open(access, "a", G1);
      const calls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath([], LANDS, calls);
      const none = thrown(() =>
        MergeQueueOps.enqueue(access, path, owner, n, {}, T0),
      );
      protect(access, { ...config, grouping: "HEADGREEN" });
      const headgreen = thrown(() =>
        MergeQueueOps.enqueue(access, path, owner, n, {}, T0),
      );
      protect(access, config);
      const jump = thrown(() =>
        MergeQueueOps.enqueue(access, path, owner, n, { jump: true }, T0),
      );
      const moved = thrown(() =>
        MergeQueueOps.enqueue(access, path, owner, n, { expectedHead: G2 }, T0),
      );
      return {
        none: [none.status, none.message],
        headgreen: [headgreen.status, headgreen.message],
        jump: jump.status,
        moved: moved.status,
      };
    });
    expect(out.none).toEqual([422, "main has no merge queue"]);
    expect(out.headgreen[0]).toBe(422);
    expect(out.headgreen[1]).toMatch(
      /HEADGREEN, which githost doesn't support/,
    );
    expect(out.jump).toBe(403);
    expect(out.moved).toBe(409);
  });

  it("queues in order, builds the first group at once, and arms its stall deadline", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath([], LANDS, calls);
      const first = MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      const second = MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      const again = MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      return {
        positions: [first.position, second.position, again.position],
        states: MergeQueueSql.selectBase(access.context.sql, "main").map(
          (e) => e.state,
        ),
        messages: queued(access),
        timeline: eventTypes(access).filter((t) => t.startsWith("merge_queue")),
      };
    });
    expect(out.positions).toEqual([1, 2, 2]);
    expect(out.states).toEqual(["building", "queued"]);
    expect(
      out.messages.filter((m) => m.type === "merge-queue/build"),
    ).toHaveLength(1);
    expect(out.messages).toContainEqual({
      type: "merge-queue/tick",
      scheduled: T0 + MergeQueueOps.STEP_STALL_MS,
    });
    expect(out.timeline).toEqual(["merge_queue.added", "merge_queue.added"]);
  });

  it("keeps the act that entered it with its entry, and builds its group as it", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath(
        [{ ok: true, oid: "3".repeat(40), login: "mona" }],
        LANDS,
        calls,
      );
      const agent: MergeQueueOps.Enterer = {
        acting: acting(AGENT, "write", OWNER),
        bypass: false,
        reviewers: ALL_WRITE,
      };
      MergeQueueOps.enqueue(access, path, agent, a, {}, T0);
      await drain(access, path, 1);
      return {
        entry: entryAct(access, a)?.chain,
        group: calls.groups.map((g) => g.by.chain),
        logins: calls.logins,
      };
    });
    expect(out.entry).toEqual([OWNER]);
    expect(out.group).toEqual([[OWNER]]);
    // The group's ref is written naming the enqueuer the build looked up (githost#18).
    expect(out.logins[0]).toBe("mona");
  });

  it("lists each pull's place in its base's queue, in one read, and its revision", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const c = open(access, "c", G1);
      const path = fakePath([], LANDS, {
        groups: [],
        lands: [],
        refs: [],
        logins: [],
      });
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0 + 1);
      const listed = MergeQueueOps.listedEntries(access, [b, c]);
      return {
        named: MergeQueueOps.readQueue(access, "main").entries.map((e) => [
          e.number,
          e.title,
          e.author,
        ]),
        entered: MergeQueueOps.entryVal(access, b)?.title,
        pageEntry: (() => {
          const stored = PullsSql.select(access.context.sql, 1001, b);
          if (stored === undefined) throw new Error("b is stored");
          const v = MergeQueueOps.pullVal(access, stored);
          return [
            v.queueEntry?.position,
            v.queueEntry?.state,
            v.queueEntry?.title,
          ];
        })(),
        notQueued: (() => {
          const stored = PullsSql.select(access.context.sql, 1001, c);
          if (stored === undefined) throw new Error("c is stored");
          return MergeQueueOps.pullVal(access, stored).queueEntry;
        })(),
        b: listed.get(b),
        c: listed.has(c),
        revision: PullsSql.select(access.context.sql, 1001, a)?.revision,
      };
    });
    // b is second behind a (not in the asked numbers, but in its base's queue); c isn't queued.
    expect(out.b).toEqual({ position: 2, state: "queued", enqueuedAt: T0 + 1 });
    expect(out.c).toBe(false);
    // The queue page names each entry: its pull's title and who opened it.
    expect(out.named).toEqual([
      [1, "Change a", { accountId: AGENT, ownerId: OWNER }],
      [2, "Change b", { accountId: AGENT, ownerId: OWNER }],
    ]);
    expect(out.entered).toBe("Change b");
    // A pull's own page reads its whole entry (GET /pulls/:n), and none when it isn't queued.
    expect(out.pageEntry).toEqual([2, "QUEUED", "Change b"]);
    expect(out.notQueued).toBeNull();
    expect(out.revision).toBe(1);
  });

  it("lets a bypasser jump to the front, rebuilding the groups behind it", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath(
        [{ ok: true, oid: "3".repeat(40), login: "mona" }],
        LANDS,
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      // a's group builds; a waits on checks it doesn't need, so it lands... stop before that:
      // b jumps while a's group exists.
      await drain(access, path, 1);
      MergeQueueOps.enqueue(access, path, bypasser, b, { jump: true }, T0);
      return {
        order: MergeQueueSql.selectBase(access.context.sql, "main").map((e) => [
          e.number,
          e.state,
        ]),
        dropped: calls.refs.filter((r) => r.new === null).map((r) => r.ref),
        a,
        b,
      };
    });
    expect(out.order[0]).toEqual([out.b, "building"]);
    expect(out.order[1]?.[0]).toBe(out.a);
    expect(out.dropped).toHaveLength(1);
  });
});

describe("a retired agent's work handed back (POST /hand-back)", () => {
  /** The timeline's last item of `event` on `number`: who did it, and its facts. */
  const said = (
    access: Repo.ContextAccess,
    number: number,
    event: string,
  ): unknown => {
    const row = access.context.sql
      .exec<{ actor: number | null; data: string }>(
        "SELECT actor_id AS actor, data FROM issue_events WHERE number = ? AND event = ? ORDER BY event_id DESC LIMIT 1",
        number,
        event,
      )
      .toArray()[0];
    return row === undefined
      ? undefined
      : [row.actor, JSON.parse(row.data) as unknown];
  };
  /** Asked or assigned by OTHER, who can write. */
  const ASKED = actOf(OTHER);

  /** `access`, its Tenant giving `roles` to whoever's asked about, and keeping what it was asked. */
  const withRoles = (
    access: Repo.ContextAccess,
    roles: Reach.RolesAnswer["roles"],
    asked: Reach.RolesBody[],
  ): Repo.ContextAccess => ({
    ...access,
    context: {
      ...access.context,
      ports: {
        ...access.context.ports,
        tenant: {
          ...access.context.ports.tenant,
          roles: (_tenantId, body) => {
            asked.push(body);
            return Promise.resolve({ roles });
          },
        },
      },
    },
  });

  it("retired (POST /hand-back), hands its creator its assignments, review requests and pull requests, each naming it, once", async () => {
    await withCollab(async (base) => {
      const asked: Reach.RolesBody[] = [];
      const access = withRoles(
        base,
        [
          {
            repoId: base.context.entity.repoId,
            accountId: PERSON,
            role: "write",
          },
        ],
        asked,
      );
      world(access);
      const { sql } = access.context;
      const issue = IssuesOps.openIssue(
        access,
        acting(OTHER, "write", OWNER),
        { create: { title: "Add a results page" }, mentions: [] },
        T0,
      ).number;
      IssuesSql.insertAssignee(sql, issue, AGENT, ActsSql.put(sql, ASKED));
      IssuesSql.insertAssignee(sql, issue, OTHER, ActsSql.put(sql, ASKED));
      const mine = open(access, "a", "1".repeat(40));
      const theirs = PullsOps.openPull(
        access,
        acting(OTHER, "write", OWNER),
        {
          create: {
            title: "Change b",
            head: { ref: "b", oid: "2".repeat(40), repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.insertReviewer(sql, theirs, "account", AGENT, ASKED, T0);
      // What the agent asked of another on its own pull request.
      PullsSql.insertReviewer(sql, mine, "account", OTHER, actOf(AGENT), T0);
      const handedFrom = { accountId: AGENT, ownerId: OWNER };
      const body = {
        agentId: AGENT,
        ownerId: OWNER,
        to: { accountId: PERSON, ownerId: null, chain: [] },
      };
      expect(await AgentWorkOps.handBack(access, body, T0 + 1)).toEqual({
        handed: 3,
        unreached: 0,
        more: false,
      });
      // The creator's role here is the Tenant's to say, asked once.
      expect(asked).toEqual([
        {
          repos: [access.context.entity.repoId],
          accounts: [PERSON],
          assignable: true,
          chains: [],
        },
      ]);
      expect(IssuesSql.selectAssignees(sql, issue)).toEqual([PERSON, OTHER]);
      expect(IssuesSql.selectAssignees(sql, mine)).toEqual([PERSON]);
      expect(PullsSql.selectReviewers(sql, theirs)).toEqual({
        accounts: [PERSON],
        teams: [],
      });
      expect(said(access, issue, "unassigned")).toEqual([
        PERSON,
        { event: "unassigned", assignee: AGENT, handedFrom },
      ]);
      expect(said(access, issue, "assigned")).toEqual([
        PERSON,
        { event: "assigned", assignee: PERSON, handedFrom },
      ]);
      expect(said(access, mine, "assigned")).toEqual([
        PERSON,
        { event: "assigned", assignee: PERSON, handedFrom },
      ]);
      expect(said(access, theirs, "review_requested")).toEqual([
        PERSON,
        { event: "review_requested", reviewer: PERSON, team: null, handedFrom },
      ]);
      // Nobody asks for that review any more: it ends, by githost (program#393 journey 5).
      expect(PullsSql.selectReviewers(sql, mine)).toEqual({
        accounts: [],
        teams: [],
      });
      expect(said(access, mine, "review_request_removed")).toEqual([
        null,
        {
          event: "review_request_removed",
          reviewer: OTHER,
          team: null,
          handedFrom,
        },
      ]);
      // Asked again, as when the answer was lost, there's nothing left to hand.
      expect(await AgentWorkOps.handBack(access, body, T0 + 2)).toEqual({
        handed: 0,
        unreached: 0,
        more: false,
      });
    });
  });

  it("asked of its creator's own pull request, the agent's request only ends", async () => {
    await withCollab(async (base) => {
      const access = withRoles(
        base,
        [
          {
            repoId: base.context.entity.repoId,
            accountId: PERSON,
            role: "write",
          },
        ],
        [],
      );
      world(access);
      const { sql } = access.context;
      const n = PullsOps.openPull(
        access,
        acting(PERSON, "write", null),
        {
          create: {
            title: "Change c",
            head: { ref: "c", oid: "3".repeat(40), repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.insertReviewer(sql, n, "account", AGENT, actOf(PERSON), T0);
      const body = {
        agentId: AGENT,
        ownerId: OWNER,
        to: { accountId: PERSON, ownerId: null, chain: [] },
      };
      expect(await AgentWorkOps.handBack(access, body, T0 + 1)).toEqual({
        handed: 1,
        unreached: 0,
        more: false,
      });
      expect(PullsSql.selectReviewers(sql, n)).toEqual({
        accounts: [],
        teams: [],
      });
      expect(said(access, n, "review_requested")).toBeUndefined();
    });
  });

  it("hand-back acts with the creator's own role: where the creator may not be assigned, the agent is only taken off", async () => {
    await withCollab(async (base) => {
      // The creator holds no role here: never had one (the agent's own pull request needs none), or
      // no longer does (removed after the agent was assigned and asked).
      const asked: Reach.RolesBody[] = [];
      const access = withRoles(base, [], asked);
      world(access);
      const { sql } = access.context;
      const issue = IssuesOps.openIssue(
        access,
        acting(OTHER, "write", OWNER),
        { create: { title: "Add a results page" }, mentions: [] },
        T0,
      ).number;
      IssuesSql.insertAssignee(sql, issue, AGENT, ActsSql.put(sql, ASKED));
      const mine = open(access, "a", "1".repeat(40));
      const theirs = PullsOps.openPull(
        access,
        acting(OTHER, "write", OWNER),
        {
          create: {
            title: "Change b",
            head: { ref: "b", oid: "2".repeat(40), repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.insertReviewer(sql, theirs, "account", AGENT, ASKED, T0);
      const handedFrom = { accountId: AGENT, ownerId: OWNER };
      // An agent creator: its own chain goes with it, as the Tenant judges an agent.
      const body = {
        agentId: AGENT,
        ownerId: OWNER,
        to: { accountId: PERSON, ownerId: OWNER, chain: [OWNER] },
      };
      expect(await AgentWorkOps.handBack(access, body, T0 + 1)).toEqual({
        handed: 2,
        unreached: 2,
        more: false,
      });
      expect(asked.map((a) => a.chains)).toEqual([
        [{ accountId: PERSON, chain: [OWNER] }],
      ]);
      // Taken off by githost itself, naming the agent; nobody put on.
      expect(IssuesSql.selectAssignees(sql, issue)).toEqual([]);
      expect(said(access, issue, "unassigned")).toEqual([
        null,
        { event: "unassigned", assignee: AGENT, handedFrom },
      ]);
      expect(said(access, issue, "assigned")).toBeUndefined();
      expect(PullsSql.selectReviewers(sql, theirs)).toEqual({
        accounts: [],
        teams: [],
      });
      expect(said(access, theirs, "review_request_removed")).toEqual([
        null,
        {
          event: "review_request_removed",
          reviewer: AGENT,
          team: null,
          handedFrom,
        },
      ]);
      expect(said(access, theirs, "review_requested")).toBeUndefined();
      // Its own pull request is left as it was: nothing of the agent's to undo there.
      expect(IssuesSql.selectAssignees(sql, mine)).toEqual([]);
      expect(said(access, mine, "assigned")).toBeUndefined();
      // Again: nothing left of the agent's to take off.
      expect(await AgentWorkOps.handBack(access, body, T0 + 2)).toEqual({
        handed: 0,
        unreached: 0,
        more: false,
      });
    });
  });
  it("hand-back passes over an item it can't write, taking only the agent off it, and hands the rest", async () => {
    await withCollab(async (base) => {
      const access = withRoles(base, [], []);
      world(access);
      const { sql } = access.context;
      const open1 = (title: string): number =>
        IssuesOps.openIssue(
          access,
          acting(OTHER, "write", OWNER),
          { create: { title }, mentions: [] },
          T0,
        ).number;
      const bad = open1("Refuses every write");
      const good = open1("Takes the hand-back");
      IssuesSql.insertAssignee(sql, bad, AGENT, ActsSql.put(sql, ASKED));
      IssuesSql.insertAssignee(sql, good, AGENT, ActsSql.put(sql, ASKED));
      // Whatever refuses the write (seen live: updateIssue under setAssignees threw on one issue,
      // and every retry of the retirement failed the same way, about once a second).
      sql.exec(
        "CREATE TRIGGER refuse_bad BEFORE UPDATE ON issues WHEN old.number = " +
          String(bad) +
          " BEGIN SELECT RAISE(ABORT, 'refused'); END",
      );
      const body = {
        agentId: AGENT,
        ownerId: OWNER,
        to: { accountId: PERSON, ownerId: OWNER, chain: [OWNER] },
      };
      expect(await AgentWorkOps.handBack(access, body, T0 + 1)).toEqual({
        handed: 1,
        unreached: 2,
        more: false,
      });
      // The good one went as ever; the bad one's savepoint rolled back whole (no event), and the
      // agent was only taken off it, so a repeat doesn't find it again.
      expect(IssuesSql.selectAssignees(sql, good)).toEqual([]);
      expect(said(access, good, "unassigned")).toBeDefined();
      expect(IssuesSql.selectAssignees(sql, bad)).toEqual([]);
      expect(said(access, bad, "unassigned")).toBeUndefined();
      expect(await AgentWorkOps.handBack(access, body, T0 + 2)).toEqual({
        handed: 0,
        unreached: 0,
        more: false,
      });
    });
  });
});

describe("merge queue: building and landing", () => {
  it("keeps each enqueuer's credential as they enqueued with its entry, and lands within it (githost#58)", async () => {
    const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
    const paths = [{ source: "this token", paths: ["team/"] }];
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const path = fakePath(
        [
          { ok: true, oid: "3".repeat(40), login: "mona" },
          { ok: true, oid: "4".repeat(40), login: "mona" },
        ],
        LANDS,
        calls,
      );
      const { credential } = owner.acting.act;
      const narrowed = withAct(owner.acting, {
        credential: { ...credential, paths },
      });
      MergeQueueOps.enqueue(
        access,
        path,
        { ...owner, acting: narrowed },
        a,
        {},
        T0,
      );
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      const kept = [a, b].map((n) => entryAct(access, n)?.credential.paths);
      await drain(access, path, 8);
      return { kept };
    });
    expect(out.kept).toEqual([paths, []]);
    // Each landing carries its enqueuer's act to MergePath (which hands it to the closing it arms).
    expect(calls.lands.map((l) => l.by.credential.paths)).toEqual([paths, []]);
  });

  it("builds each group on the one ahead and lands them in order through MergePath", async () => {
    const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const path = fakePath(
        [
          { ok: true, oid: "3".repeat(40), login: "mona" },
          { ok: true, oid: "4".repeat(40), login: "mona" },
        ],
        LANDS,
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      await drain(access, path, 8);
      return {
        left: MergeQueueSql.selectBase(access.context.sql, "main").length,
        merged: [
          PullsSql.selectRow(access.context.sql, a)?.mergedAt,
          PullsSql.selectRow(access.context.sql, b)?.mergedAt,
        ],
        tip: access.context.sql
          .exec<{ oid: string }>(
            "SELECT oid FROM refs WHERE name = 'refs/heads/main'",
          )
          .one().oid,
        a,
      };
    });
    expect(calls.groups.map((g) => [g.onto, g.method])).toEqual([
      [A, "squash"],
      ["3".repeat(40), "squash"],
    ]);
    expect(calls.groups[0]?.message).toBe(`Change a (#${String(out.a)})`);
    expect(calls.lands.map((l) => [l.groupBase, l.groupHead])).toEqual([
      [A, "3".repeat(40)],
      ["3".repeat(40), "4".repeat(40)],
    ]);
    expect(out.left).toBe(0);
    expect(out.merged).toEqual([T0, T0]);
    expect(out.tip).toBe("4".repeat(40));
    // Each group's ref was written, then dropped once it landed.
    expect(calls.refs.filter((r) => r.new !== null)).toHaveLength(2);
    expect(calls.refs.filter((r) => r.new === null)).toHaveLength(2);
  });

  it("sends the Tenant each pull's queue entry as each step changes how it shows, and none once it lands", async () => {
    const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const fake = fakePath(
        [
          { ok: true, oid: "3".repeat(40), login: "mona" },
          { ok: true, oid: "4".repeat(40), login: "mona" },
        ],
        LANDS,
        calls,
      );
      // A landing records the merge as MergePath's does, with its event.
      const path: Path.Path = {
        ...fake,
        forgetLand: () => undefined,
        applyLand: (on, ask) => {
          on.context.sql.exec(
            "UPDATE refs SET oid = ? WHERE name = ?",
            ask.groupHead,
            "refs/heads/" + ask.base,
          );
          PullsOps.recordMerged(
            on,
            acting(OWNER, "admin"),
            ask.number,
            {
              at: T0,
              by: ask.enqueuer,
              oid: ask.groupHead,
              method: ask.method,
            },
            null,
          );
          return "ok";
        },
      };
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      // The first group builds at once, with no event of its own.
      const entered = [lastSent(access, a).queue, lastSent(access, b).queue];
      await drain(access, path, 8);
      return {
        entered,
        landed: [lastSent(access, a), lastSent(access, b)].map((e) => ({
          queue: e.queue,
          mergedAt: e.mergedAt,
        })),
      };
    });
    expect(out.entered.map((q) => [q?.base, q?.state, q?.enqueuedAt])).toEqual([
      ["main", "building", T0],
      ["main", "queued", T0],
    ]);
    expect(out.entered[0]?.seq).toBeLessThan(out.entered[1]?.seq ?? 0);
    expect(out.landed).toEqual([
      { queue: null, mergedAt: T0 },
      { queue: null, mergedAt: T0 },
    ]);
  });

  it("starts CI on each group it builds, as its enqueuer and with no push event, and cancels it when the group goes", async () => {
    const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const dispatches = () =>
        sql
          .exec<{ state: string; actorId: number; body: string }>(
            "SELECT state, actor_id AS actorId, body FROM ci_dispatches WHERE group_ref IS NOT NULL ORDER BY rowid",
          )
          .toArray()
          .map((r) => {
            const body: unknown = JSON.parse(r.body);
            return { state: r.state, actorId: r.actorId, body };
          });
      world(access);
      protect(access, config, ["ci/test"]);
      passing(access, G1, G2);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const path = fakePath(
        ["3", "4", "5"].map((c) => ({
          ok: true,
          oid: c.repeat(40),
          login: "mona",
        })),
        LANDS,
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      await drain(access, path);
      const built = dispatches();
      MergeQueueOps.remove(
        access,
        path,
        a,
        { code: "MANUAL", detail: null, by: acting(OWNER, "admin") },
        T0,
      );
      const dropped = dispatches().map((d) => d.state);
      await drain(access, path);
      const rebuilt = dispatches();
      // Its check passes: it lands, and what else its group started ends with it.
      passing(access, "5".repeat(40));
      MergeQueueOps.checksChanged(access, path, "5".repeat(40), T0);
      await drain(access, path);
      return {
        a,
        b,
        built,
        dropped,
        rebuilt,
        landed: dispatches().map((d) => d.state),
        merged: PullsSql.selectRow(sql, b)?.mergedAt,
        events: eventTypes(access),
      };
    });
    const refA = MergeQueueOps.groupRefOf("main", out.a, G1);
    const refB = MergeQueueOps.groupRefOf("main", out.b, G2);
    const started = (ref: string, sha: string, baseSha: string) => [
      {
        state: "pending",
        actorId: OWNER,
        body: { event: "push", sha, ref },
      },
      {
        state: "pending",
        actorId: OWNER,
        body: {
          event: "merge_group",
          sha,
          ref,
          mergeGroup: { baseRef: "refs/heads/main", baseSha },
        },
      },
    ];
    expect(out.built).toEqual([
      ...started(refA, "3".repeat(40), A),
      ...started(refB, "4".repeat(40), "3".repeat(40)),
    ]);
    // The one behind was built on the one that left, so both groups go and it's built again.
    expect(out.dropped).toEqual(Array<string>(4).fill("cancelled"));
    expect(out.rebuilt.slice(4)).toEqual(started(refB, "5".repeat(40), A));
    expect(out.merged).toBe(T0);
    expect(out.landed).toEqual(Array<string>(6).fill("cancelled"));
    expect(out.events).not.toContain("refs.pushed");
  });

  it("clears the Tenant's entry when a pull leaves the queue without merging, and leaves the one behind queued", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath(
        [],
        { ok: true, acting: owner.acting, bypass: false, reviewers: ALL_WRITE },
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      const queued = [lastSent(access, a).queue, lastSent(access, b).queue];
      MergeQueueOps.remove(
        access,
        path,
        a,
        { by: owner.acting, code: "MANUAL", detail: null },
        T0 + 1,
      );
      return {
        queued: queued.map((q) => q !== null),
        left: lastSent(access, a),
        behind: lastSent(access, b).queue,
      };
    });
    expect(out.queued).toEqual([true, true]);
    expect(out.left.queue).toBeNull();
    expect(out.left.state).toBe("open");
    expect(out.behind).not.toBeNull();
  });

  it("re-judges the enqueuer at landing: a refusal removes it with BRANCH_PROTECTIONS and turns auto-merge off", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath(
        [{ ok: true, oid: "3".repeat(40), login: "mona" }],
        {
          ok: false,
          refused: "paths",
          reason: "may not write .github/workflows/ci.yml",
        },
        calls,
      );
      const withAuto: Repo.ContextAccess = {
        ...access,
        context: {
          ...access.context,
          entity: {
            ...access.context.entity,
            settings: {
              ...access.context.entity.settings,
              allowAutoMerge: true,
            },
          },
        },
      };
      MergeOps.enableAutoMerge(
        withAuto,
        acting(OWNER, "admin"),
        a,
        { method: "squash" },
        T0,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      await drain(access, path, 4);
      return {
        lands: calls.lands.length,
        queued: MergeQueueSql.selectEntry(access.context.sql, a),
        merged: PullsSql.selectRow(access.context.sql, a)?.mergedAt,
        auto: MergeSql.selectAutoMerge(access.context.sql, a),
        removed: removalOf(access, a),
      };
    });
    expect(out.lands).toBe(1);
    expect(out.queued).toBeUndefined();
    expect(out.merged).toBeNull();
    expect(out.auto).toBeNull();
    expect(out.removed.code).toBe("BRANCH_PROTECTIONS");
    expect(out.removed.detail).toMatch(
      /may not write .github\/workflows\/ci.yml/,
    );
  });

  it("removes a conflicting group (MERGE_CONFLICT) and one the engine can't build three times", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath(
        [
          { ok: false, conflict: ["src/a.ts", "src/b.ts"] },
          { ok: false, failed: "engine down" },
          { ok: false, failed: "engine down" },
          { ok: false, failed: "engine down" },
        ],
        LANDS,
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      await drain(access, path, 8);
      return {
        left: MergeQueueSql.selectBase(access.context.sql, "main").length,
        builds: calls.groups.map((g) => g.number),
        a,
        b,
      };
    });
    expect(out.builds).toEqual([out.a, out.b, out.b, out.b]);
    expect(out.left).toBe(0);
  });

  it("keeps a pull out until its own required checks pass, waits on the group's, and the tick removes a group past its timeout (CI_TIMEOUT)", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config, ["ci/test"]);
      const a = open(access, "a", G1);
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath(
        [{ ok: true, oid: "3".repeat(40), login: "mona" }],
        LANDS,
        calls,
      );
      // The pull's own required checks keep it out until they pass at its head, as main kept it.
      const entry = () =>
        thrown(() => MergeQueueOps.enqueue(access, path, owner, a, {}, T0));
      const pending = entry();
      const status = (state: "failure" | "success") =>
        CiOps.createStatus(
          access,
          acting(AGENT, "write", OWNER),
          G1,
          { state, context: "ci/test" },
          T0,
        );
      status("failure");
      const failing = entry();
      status("success");
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      await drain(access, path, 2);
      const waiting = MergeQueueSql.selectEntry(access.context.sql, a)?.state;
      // The queue page's entry: its group's required checks, waiting on the group's head.
      const shown = MergeQueueOps.readQueue(access, "main").entries[0];
      const checksAt =
        MergeQueueSql.selectEntry(access.context.sql, a)?.checksAt ?? 0;
      const due = checksAt + config.timeout * 60_000;
      // The build's stall tick was armed first and is earlier; when it runs it
      // finds nothing stalled and arms the checks' deadline in its place.
      for (const t of queued(access).filter(
        (m) => m.type === "merge-queue/tick" && m.scheduled < due,
      ))
        MergeQueueOps.tick(access, path, "main", t.scheduled, t.scheduled);
      const ticks = queued(access).filter((m) => m.type === "merge-queue/tick");
      MergeQueueOps.tick(access, path, "main", due, due);
      return {
        pending: [pending.status, pending.message],
        failing: [failing.status, failing.message],
        waiting,
        shown: shown?.checks,
        due,
        ticks,
        after: MergeQueueSql.selectEntry(access.context.sql, a),
      };
    });
    expect(out.pending).toEqual([
      422,
      expect.stringMatching(/waiting for required checks .*ci\/test/),
    ]);
    expect(out.failing).toEqual([
      422,
      expect.stringMatching(/required checks failed .*ci\/test/),
    ]);
    expect(out.waiting).toBe("awaiting_checks");
    expect(out.shown).toEqual({
      state: "pending",
      waiting: false,
      contexts: [{ context: "ci/test", state: "pending", runner: false }],
    });
    expect(out.ticks.map((t) => t.scheduled)).toContain(out.due);
    expect(out.after).toBeUndefined();
  });

  it("starts a group's check timeout when its job gets a runner, and drops nobody while it waits for one", async () => {
    const GROUP = "3".repeat(40);
    const JOB = 900;
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config, ["ci/test"]);
      const a = open(access, "a", G1);
      const { sql } = access.context;
      CiOps.createStatus(
        access,
        acting(AGENT, "write", OWNER),
        G1,
        { state: "success", context: "ci/test" },
        T0,
      );
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath(
        [{ ok: true, oid: GROUP, login: "mona" }],
        LANDS,
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      await drain(access, path, 2);
      // The group's ci/test job, waiting for one of the payer's places.
      sql.exec(
        "INSERT INTO ci_checks (check_id, kind, suite_id, head_oid, name, status, creator_id, created_at, updated_at) " +
          "VALUES (?, 'job', 1, ?, 'ci/test', 'queued', ?, ?, ?)",
        JOB,
        GROUP,
        OWNER,
        T0,
        T0,
      );
      sql.exec(
        "INSERT INTO ci_job_plans (job_id, run_id, file_id, matrix, strategy, phase) " +
          "VALUES (?, 1, 'ci', '{}', '{}', 'place')",
        JOB,
      );
      const checksAt = MergeQueueSql.selectEntry(sql, a)?.checksAt ?? 0;
      const timeout = config.timeout * 60_000;
      const ticks = () =>
        queued(access)
          .filter((m) => m.type === "merge-queue/tick")
          .map((m) => m.scheduled);
      // Every tick due by long past its timeout runs, and none removes it.
      for (const at of ticks())
        MergeQueueOps.tick(access, path, "main", at, at);
      const waited = {
        state: MergeQueueSql.selectEntry(sql, a)?.state,
        shown: MergeQueueOps.readQueue(access, "main").entries[0]?.checks
          ?.waiting,
        armed: ticks(),
      };
      // One that needs another hasn't started either, while that one waits for a place.
      const phase = (to: string, id: number) =>
        sql.exec("UPDATE ci_job_plans SET phase = ? WHERE job_id = ?", to, id);
      sql.exec(
        "INSERT INTO ci_job_plans (job_id, run_id, file_id, matrix, strategy, phase) " +
          "VALUES (?, 1, 'ci', '{}', '{}', 'place')",
        JOB + 1,
      );
      phase("waiting", JOB);
      const needing = CiSql.jobsStarted(sql, GROUP, ["ci/test"]).waiting;
      phase("over", JOB + 1);
      const ready = CiSql.jobsStarted(sql, GROUP, ["ci/test"]).waiting;
      phase("place", JOB);
      // Its place comes an hour on: the timeout runs from then.
      const placed = checksAt + 60 * 60_000;
      CiPlansSql.setPlaced(sql, JOB, placed);
      MergeQueueOps.jobsPlaced(access, [GROUP], placed);
      const armed = ticks();
      MergeQueueOps.tick(
        access,
        path,
        "main",
        placed + timeout,
        placed + timeout,
      );
      return {
        waited,
        needs: [needing, ready],
        armed,
        unplaced: checksAt + timeout,
        due: placed + timeout,
        after: MergeQueueSql.selectEntry(sql, a),
      };
    });
    expect(out.waited.state).toBe("awaiting_checks");
    expect(out.waited.shown).toBe(true);
    expect(out.needs).toEqual([true, false]);
    // The tick armed before its job existed, at its timeout from when it began waiting, ran above
    // and kept it: its job waits for a runner.
    expect(out.waited.armed).toContain(out.unplaced);
    expect(out.armed).toContain(out.due);
    expect(out.after).toBeUndefined();
  });
});

describe("merge queue: what moves under it", () => {
  it("a pushed head leaves the queue with auto-merge kept, and a deleted base clears it", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath([], LANDS, calls);
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      MergeQueueOps.headMoved(
        access,
        path,
        acting(AGENT, "write", OWNER),
        {
          number: a,
          head: "5".repeat(40),
          base: A,
          forced: false,
          pastPaths: false,
          changedPaths: [],
          keepApprovals: false,
          act: actOf(AGENT, OWNER),
        },
        T0 + 1,
      );
      const afterPush = MergeQueueSql.selectBase(
        access.context.sql,
        "main",
      ).map((e) => e.number);
      access.context.sql.exec(
        "DELETE FROM refs WHERE name = 'refs/heads/main'",
      );
      MergeQueueOps.baseMoved(access, path, "main", null, T0 + 2);
      // The push's transaction only drops the groups; the tick, armed for now, clears the entries.
      const afterDelete = MergeQueueSql.selectBase(access.context.sql, "main");
      const armed = queued(access).filter(
        (m) => m.type === "merge-queue/tick" && m.scheduled === T0 + 2,
      ).length;
      MergeQueueOps.tick(access, path, "main", T0 + 2, T0 + 2);
      return {
        afterPush,
        afterDelete: afterDelete.map((e) => e.state),
        armed,
        afterTick: MergeQueueSql.selectBase(access.context.sql, "main"),
        removal: removalOf(access, b),
        b,
      };
    });
    expect(out.afterPush).toEqual([out.b]);
    expect(out.afterDelete).toEqual(["queued"]);
    expect(out.armed).toBe(1);
    expect(out.afterTick).toEqual([]);
    expect(out.removal).toEqual({
      code: "QUEUE_CLEARED",
      detail: "main was deleted",
    });
  });

  it("a comment on a queued pull's branch keeps its place: its group and those behind are built again", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config, ["ci/test"]);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      passing(access, G1, G2);
      const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
      const path = fakePath(
        ["6", "7", "8", "9"].map((c) => ({
          ok: true,
          oid: c.repeat(40),
          login: "mona",
        })),
        LANDS,
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      await drain(access, path);
      const said = "5".repeat(40);
      MergeQueueOps.pushedHead(
        access,
        path,
        acting(PERSON, "read"),
        {
          branch: "a",
          before: G1,
          after: said,
          forced: false,
          quiet: true,
          act: actOf(PERSON, null, { role: "read" }),
        },
        T0 + 1,
      );
      await drain(access, path);
      return {
        a,
        b,
        said,
        entries: MergeQueueSql.selectBase(access.context.sql, "main").map(
          (e) => [e.number, e.head, e.state],
        ),
        groups: calls.groups.map((g) => [g.number, g.head]),
        lands: calls.lands.length,
      };
    });
    expect(out.entries).toEqual([
      [out.a, out.said, "awaiting_checks"],
      [out.b, G2, "awaiting_checks"],
    ]);
    expect(out.groups).toEqual([
      [out.a, G1],
      [out.b, G2],
      [out.a, out.said],
      [out.b, G2],
    ]);
    expect(out.lands).toBe(0);
  });

  it("only the tick due now runs: a superseded one is a no-op", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const path = fakePath([], LANDS, {
        groups: [],
        lands: [],
        refs: [],
        logins: [],
      });
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.tick(access, path, "main", T0 + 1, T0 + 1);
      return MergeQueueSql.selectEntry(access.context.sql, a)?.state;
    });
    expect(out).toBe("building");
  });

  it("verdictOf: no contexts passes; a failure fails; a missing context waits", () => {
    expect(MergeQueueOps.verdictOf([], [])).toBe("success");
    expect(
      MergeQueueOps.verdictOf(
        ["a", "b"],
        [
          { context: "a", state: "success" },
          { context: "b", state: "failure" },
        ],
      ),
    ).toBe("failure");
    expect(
      MergeQueueOps.verdictOf(["a", "b"], [{ context: "a", state: "success" }]),
    ).toBe("pending");
  });
});

/** The base's armed tick mark, as merge_queue_ticks holds it. */
function armedDue(access: Repo.ContextAccess): number | null {
  return (
    access.context.sql
      .exec<{ due: number }>(
        "SELECT due FROM merge_queue_ticks WHERE base = 'main'",
      )
      .toArray()[0]?.due ?? null
  );
}

const REVIEWS = {
  count: 0,
  dismissStale: false,
  lastPush: false,
  codeOwners: false,
};

describe("merge queue: judged as things stand", () => {
  it("a tick judges each entry as it stands after the removals before it (only the broken head goes)", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config, ["ci/test"]);
      // Their own heads passed; the groups' head (G1, below) has no checks.
      const a = open(access, "a", "4".repeat(40));
      const b = open(access, "b", "5".repeat(40));
      passing(access, "4".repeat(40), "5".repeat(40));
      const path = fakePath([], LANDS, {
        groups: [],
        lands: [],
        refs: [],
        logins: [],
      });
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      // Both groups built, and both failed: b's group contains a's change.
      access.context.sql.exec(
        "UPDATE merge_queue_entries SET state = 'failed', group_base = ?, group_head = ?, group_ref = 'refs/heads/gh-readonly-queue/main/pr-' || number",
        A,
        G1,
      );
      MergeQueueOps.tick(access, path, "main", armedDue(access) ?? T0, T0 + 5);
      return {
        left: MergeQueueSql.selectBase(access.context.sql, "main").map((e) => [
          e.number,
          e.state,
        ]),
        removedA: removalOf(access, a).code,
        removedB: removalOf(access, b).code,
        b,
      };
    });
    expect(out.removedA).toBe("CI_FAILURE");
    expect(out.removedB).toBeNull();
    expect(out.left).toEqual([[out.b, "building"]]);
  });

  it("re-reads the group's checks at landing: one that reran after passing holds it back", async () => {
    const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config, ["ci/test"]);
      const a = open(access, "a", G1);
      passing(access, G1);
      const path = fakePath(
        [{ ok: true, oid: "3".repeat(40), login: "mona" }],
        LANDS,
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      await drain(access, path, 1);
      // Passed once (as a check's success would settle it), then the check reran: none now.
      access.context.sql.exec(
        "UPDATE merge_queue_entries SET state = 'mergeable' WHERE number = ?",
        a,
      );
      MergeQueueOps.schedule(access, "main", T0 + 1);
      await drain(access, path, 2);
      return {
        state: MergeQueueSql.selectEntry(access.context.sql, a)?.state,
        merged: PullsSql.selectRow(access.context.sql, a)?.mergedAt,
      };
    });
    expect(out.state).toBe("awaiting_checks");
    expect(out.merged).toBeNull();
  });

  it("waits at landing for code owners on the base's new tip, then lands when they're worked out", async () => {
    const calls: FakeCalls = { groups: [], lands: [], refs: [], logins: [] };
    const owners = {
      file: "CODEOWNERS",
      sets: [],
      truncated: false,
      error: null,
      unowned: 0,
      unownedSample: [],
    };
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config, [], {
        reviews: { ...REVIEWS, codeOwners: true },
      });
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      for (const [n, head] of [
        [a, G1],
        [b, G2],
      ] as const) {
        const check = MergeSql.selectCheck(access.context.sql, n);
        if (check !== undefined)
          MergeSql.putCheck(access.context.sql, n, { ...check, head, owners });
      }
      const path = fakePath(
        [
          { ok: true, oid: "3".repeat(40), login: "mona" },
          { ok: true, oid: "4".repeat(40), login: "mona" },
        ],
        LANDS,
        calls,
      );
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      await drain(access, path, 8);
      const waiting = MergeQueueSql.selectEntry(access.context.sql, b)?.state;
      const compute = queued(access).some((m) => m.type === "merge/compute");
      // merge/compute records b at the new tip, and the landing goes again.
      const check = MergeSql.selectCheck(access.context.sql, b);
      if (check !== undefined)
        MergeSql.putCheck(access.context.sql, b, {
          ...check,
          tip: "3".repeat(40),
        });
      MergeQueueOps.computed(access, b, T0 + 1);
      await drain(access, path, 2);
      return {
        waiting,
        compute,
        merged: PullsSql.selectRow(access.context.sql, b)?.mergedAt,
        removed: removalOf(access, b).code,
      };
    });
    expect(out.waiting).toBe("locked");
    expect(out.compute).toBe(true);
    expect(out.removed).toBeNull();
    expect(out.merged).toBe(T0);
  });

  it("a step that never finishes is tried again from the tick, then removed after three tries", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const path = fakePath([], LANDS, {
        groups: [],
        lands: [],
        refs: [],
        logins: [],
      });
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      const states: (string | undefined)[] = [];
      for (let i = 0; i < 3; i += 1) {
        const due = armedDue(access);
        if (due === null) break;
        MergeQueueOps.tick(access, path, "main", due, due);
        states.push(MergeQueueSql.selectEntry(access.context.sql, a)?.state);
      }
      return { states, removal: removalOf(access, a) };
    });
    expect(out.states).toEqual(["building", "building", undefined]);
    expect(out.removal.code).toBe("UNKNOWN_REMOVAL_REASON");
    expect(out.removal.detail).toMatch(/build didn't finish after 3 tries/);
  });

  it("a stalled head's removal resets the one behind it, which the same tick leaves be", async () => {
    const out = await withCollab((access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      const b = open(access, "b", G2);
      const path = fakePath([], LANDS, {
        groups: [],
        lands: [],
        refs: [],
        logins: [],
      });
      MergeQueueOps.enqueue(access, path, owner, a, {}, T0);
      MergeQueueOps.enqueue(access, path, owner, b, {}, T0);
      // Both stalled on their last try: a's removal resets b, which starts over.
      access.context.sql.exec(
        "UPDATE merge_queue_entries SET state = 'building', attempts = 2, step_at = ?",
        T0,
      );
      MergeQueueOps.tick(
        access,
        path,
        "main",
        armedDue(access) ?? T0,
        T0 + MergeQueueOps.STEP_STALL_MS,
      );
      return {
        removedA: removalOf(access, a).code,
        removedB: removalOf(access, b).code,
        left: MergeQueueSql.selectBase(access.context.sql, "main").map(
          (e) => e.number,
        ),
        b,
      };
    });
    expect(out.removedA).toBe("UNKNOWN_REMOVAL_REASON");
    expect(out.removedB).toBeNull();
    expect(out.left).toEqual([out.b]);
  });

  it("a tick mark already past never blocks a new deadline (a tick that threw is dropped)", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      return [
        MergeQueueSql.armTick(sql, "main", T0 + 100, T0),
        MergeQueueSql.armTick(sql, "main", T0 + 200, T0 + 10),
        MergeQueueSql.armTick(sql, "main", T0 + 300, T0 + 150),
        MergeQueueSql.armTick(sql, "main", T0 + 100, T0 + 150),
      ];
    });
    expect(out).toEqual([true, false, true, true]);
  });

  it("auto-merge enters the queue with the credential it was turned on with", async () => {
    const credential = {
      kind: "token",
      id: "t-1",
      limited: true,
      // All it needs, so no path is held from it and the engine isn't asked what changed.
      scopes: {
        administration: "write",
        contents: "write",
        pull_requests: "write",
        workflows: "write",
      },
      refs: [],
      paths: [],
    } as const;
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config);
      const a = open(access, "a", G1);
      MergeSql.putAutoMerge(
        access.context.sql,
        a,
        {
          method: "squash",
          commitTitle: null,
          commitMessage: null,
          enabledBy: { accountId: OWNER, ownerId: null },
        },
        actOf(OWNER, null, { credential }),
        T0,
      );
      await MergeActor.receive(
        { context: access.context },
        { type: "merge/auto", number: a },
      );
      return MergeQueueSql.selectEntry(access.context.sql, a)?.by;
    });
    expect(out?.accountId).toBe(OWNER);
    expect(out?.credential).toEqual(credential);
  });

  it("auto-merge on a strict base enters the queue with its head behind: the queue builds on the tip", async () => {
    const out = await withCollab(async (access) => {
      world(access);
      protect(access, config, [], {
        checks: { strict: true, contexts: ["ci/test"], runner: [] },
      });
      const a = open(access, "a", G1);
      passing(access, G1);
      MergeSql.putAutoMerge(
        access.context.sql,
        a,
        {
          method: "squash",
          commitTitle: null,
          commitMessage: null,
          enabledBy: { accountId: OWNER, ownerId: null },
        },
        actOf(OWNER),
        T0,
      );
      await MergeActor.receive(
        { context: access.context },
        { type: "merge/auto", number: a },
      );
      return MergeQueueSql.selectEntry(access.context.sql, a);
    });
    expect(out?.state).toBe("building");
    expect(out?.enqueuer.accountId).toBe(OWNER);
  });
});
