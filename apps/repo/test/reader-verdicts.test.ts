// Whose approval or change request moves a merge: only one given by someone who had write access when
// they gave it. A reader's is kept and shown, and decides nothing. The reviews are written straight
// through PullsOps, past the route's own check, so what's tested is the gate and what it reads.
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import type * as Reach from "../src/tenant/reach/reach.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergePath from "../src/merge/merge-path.ts";
import * as MergeReviewers from "../src/merge/merge-reviewers.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import type * as Merge from "../src/merge/merge.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../src/merge-queue/merge-queue-path.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import type { Role } from "../src/repo/actions.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  ALL_WRITE,
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  acting,
  thrown,
  withAct,
  withCollab,
} from "./fixtures/collab-world.ts";
import * as Rules from "./fixtures/rules.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const T0 = 1_765_000_000_000;
const TEAM = 7;

const REVIEWS = {
  count: 1,
  dismissStale: false,
  lastPush: false,
  codeOwners: false,
};

const QUEUE: Protection.QueueConfig = {
  timeout: 60,
  grouping: "ALLGREEN",
  maxBuild: 5,
  maxMerge: 5,
  minMerge: 1,
  minWait: 0,
  method: "SQUASH",
};

/** PERSON owns everything, as an account; so does TEAM. */
const OWNERS: Merge.Owners = {
  file: "CODEOWNERS",
  sets: [
    {
      pattern: "*",
      names: ["@pat", "@acme/core"],
      accounts: [PERSON],
      teams: [TEAM],
      unresolved: [],
      paths: 1,
      sample: [],
    },
  ],
  truncated: false,
  error: null,
  unowned: 0,
  unownedSample: [],
};

/** main at A under `rule`, and the agent's pull from B into it, which merges cleanly. */
function pull(
  access: Repo.ContextAccess,
  rule: Partial<Protection.Rule> = {},
): number {
  const { sql } = access.context;
  sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
  Rules.put(
    sql,
    "main",
    { ...Protection.MIGRATED, reviews: REVIEWS, checks: null, ...rule },
    OWNER,
    T0,
  );
  const { number } = PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Wrap the header",
        head: { ref: "wrap", oid: B, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  );
  const clean = {
    state: "clean" as const,
    reason: null,
    conflicts: [],
    conflictCount: 0,
  };
  MergeSql.putCheck(sql, number, {
    head: B,
    tip: A,
    methods: { merge: clean, squash: clean, rebase: clean },
    owners: OWNERS,
    at: T0,
  });
  return number;
}

let clock = T0;
/** `who` gives `event` on pull `n` with `role`, as a member of `teams`. */
function review(
  access: Repo.ContextAccess,
  n: number,
  who: number,
  role: Role | null,
  event: Pulls.ReviewVerdict,
  teams: readonly number[] = [],
): Pulls.ReviewVal {
  clock += 1;
  return PullsOps.submitReview(
    access,
    acting(who, role),
    n,
    { event, body: "Said.", teams },
    clock,
  );
}

/** Auto-merge on for pull `n`, in a repository that allows it. */
function autoMerge(access: Repo.ContextAccess, n: number): void {
  const { context } = access;
  const { entity } = context;
  MergeOps.enableAutoMerge(
    {
      ...access,
      context: {
        ...context,
        entity: {
          ...entity,
          settings: { ...entity.settings, allowAutoMerge: true },
        },
      },
    },
    merger.acting,
    n,
    { method: "merge" },
    T0,
  );
}

const merger = {
  acting: acting(OWNER, "write"),
  bypass: false,
  reviewers: ALL_WRITE,
};
const reasons = (access: Repo.ContextAccess, n: number): string[] =>
  MergeOps.gate(access, merger, n).blockers.map((b) => b.reason);
const stateOf = (access: Repo.ContextAccess, n: number) =>
  PullsSql.select(access.context.sql, 1001, n)?.reviewState;

describe("a reader's verdict", () => {
  it("meets no required approval and no code owner's review, as an account or by a team", async () => {
    const out = await withCollab((access) => {
      const n = pull(access, { reviews: { ...REVIEWS, codeOwners: true } });
      const before = reasons(access, n);
      review(access, n, PERSON, "read", "APPROVE", [TEAM]);
      const triage = review(access, n, OTHER, "triage", "APPROVE", [TEAM]);
      const readers = reasons(access, n);
      const state = stateOf(access, n);
      review(access, n, PERSON, "write", "APPROVE");
      return {
        before,
        readers,
        state,
        triage: triage.state,
        writer: reasons(access, n),
        after: stateOf(access, n),
      };
    });
    expect(out.before).toEqual([
      "approval required",
      "code owner review required",
    ]);
    expect(out.readers).toEqual(out.before);
    // Kept as given, and the pull request isn't approved by it.
    expect(out.triage).toBe("APPROVED");
    expect(out.state).toBe("commented");
    expect(out.writer).toEqual([]);
    expect(out.after).toBe("approved");
  });

  it("is refused by a plain merge, the queue's entry and auto-merge", async () => {
    const plain = await withCollab((access) => {
      const n = pull(access);
      review(access, n, PERSON, "read", "APPROVE");
      return MergePath.merge(
        access,
        { acting: merger.acting, bypass: false, paths: pathGate([]) },
        n,
        { method: "merge" },
      );
    });
    expect(plain).toMatchObject({
      ok: false,
      status: 405,
      message: "protected branch: approval required",
    });
    const auto = await withCollab((access) => {
      const n = pull(access);
      autoMerge(access, n);
      review(access, n, PERSON, "read", "APPROVE");
      const reader = MergeOps.attemptDue(access, n, ALL_WRITE) !== null;
      review(access, n, OTHER, "write", "APPROVE");
      return {
        reader,
        writer: MergeOps.attemptDue(access, n, ALL_WRITE) !== null,
      };
    });
    expect(auto).toEqual({ reader: false, writer: true });
    const queue = await withCollab((access) => {
      const n = pull(access, { mergeQueue: QUEUE });
      const enter = () =>
        MergeQueueOps.enqueue(
          access,
          MergeQueuePath.domainPath,
          merger,
          n,
          {},
          T0,
        );
      review(access, n, PERSON, "read", "APPROVE");
      const refused = thrown(enter);
      review(access, n, OTHER, "write", "APPROVE");
      return {
        refused: [refused.status, refused.message],
        position: enter().position,
      };
    });
    expect(queue.refused[0]).toBe(422);
    expect(queue.refused[1]).toMatch(/it needs 1 more approving review/);
    expect(queue.position).toBe(1);
  });

  it("asking for changes blocks nothing, and takes nothing from a writer's approval", async () => {
    const out = await withCollab((access) => {
      const n = pull(access);
      review(access, n, OTHER, "write", "APPROVE");
      review(access, n, PERSON, "read", "REQUEST_CHANGES");
      return { reasons: reasons(access, n), state: stateOf(access, n) };
    });
    expect(out).toEqual({ reasons: [], state: "approved" });
  });

  it("approving clears no change request, and a reader dismisses no one's review", async () => {
    const out = await withCollab((access) => {
      const n = pull(access, { reviews: { ...REVIEWS, count: 0 } });
      const asked = review(access, n, OTHER, "write", "REQUEST_CHANGES");
      review(access, n, PERSON, "read", "APPROVE");
      const dismiss = thrown(() =>
        PullsOps.dismissReview(
          access,
          acting(PERSON, "read"),
          n,
          asked.reviewId,
          "Done.",
          clock,
        ),
      );
      return {
        reasons: reasons(access, n),
        state: stateOf(access, n),
        dismiss: dismiss.status,
      };
    });
    expect(out).toEqual({
      reasons: ["changes requested"],
      state: "changes_requested",
      dismiss: 403,
    });
  });

  it("replaces their own from when they could write: the latest stands, then it's asked whether it counts", async () => {
    const out = await withCollab((access) => {
      const n = pull(access);
      review(access, n, PERSON, "write", "APPROVE");
      const approved = reasons(access, n);
      review(access, n, PERSON, "read", "REQUEST_CHANGES");
      const since = { reasons: reasons(access, n), state: stateOf(access, n) };
      review(access, n, PERSON, "write", "APPROVE");
      return { approved, since, again: reasons(access, n) };
    });
    expect(out).toEqual({
      approved: [],
      since: { reasons: ["approval required"], state: "commented" },
      again: [],
    });
  });

  it("is never stored without a role, and one from before roles were kept counts while its giver can write", async () => {
    const out = await withCollab(async (access) => {
      const n = pull(access);
      const none = thrown(() => review(access, n, PERSON, null, "APPROVE"));
      const { reviewId } = review(access, n, PERSON, "write", "APPROVE");
      const { sql } = access.context;
      sql.exec(
        "UPDATE acts SET role = NULL WHERE id = (SELECT act FROM reviews WHERE review_id = ?)",
        reviewId,
      );
      const writes = await reasonsNow(
        tenant(access, { [PERSON]: "write" }).access,
        n,
      );
      const reads = await reasonsNow(
        tenant(access, { [PERSON]: "read" }).access,
        n,
      );
      sql.exec("UPDATE reviews SET act = 0 WHERE review_id = ?", reviewId);
      const nobodys = await reasonsNow(
        tenant(access, { [PERSON]: "write" }).access,
        n,
      );
      return { none: none.status, writes, reads, nobodys };
    });
    expect(out).toEqual({
      none: 403,
      writes: [],
      reads: ["approval required"],
      nobodys: ["approval required"],
    });
  });

  it("takes no place among the reviewers the gate weighs", async () => {
    const out = await withCollab((access) => {
      const n = pull(access);
      const { sql } = access.context;
      const { reviewId } = review(access, n, PERSON, "read", "APPROVE");
      // As many more readers as the gate weighs people, each with the same approval.
      sql.exec(
        "WITH RECURSIVE i(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM i WHERE x < ?) " +
          "INSERT INTO reviews (review_id, number, author_id, author_relation, act, state, revision, commit_oid, submitted_at, updated_at) " +
          "SELECT r.review_id + i.x, r.number, 100000 + i.x, r.author_relation, r.act, r.state, r.revision, r.commit_oid, r.submitted_at, r.updated_at " +
          "FROM reviews r, i WHERE r.review_id = ?",
        PullsSql.MAX_VERDICTS + 1,
        reviewId,
      );
      const full = PullsSql.verdictsFull(sql, n, OTHER);
      return { full, reasons: reasons(access, n) };
    });
    expect(out).toEqual({ full: false, reasons: ["approval required"] });
  });
});

/** `access`, whose Tenant answers `roles` as `now` says, and what it was asked; null: no answer. */
function tenant(
  access: Repo.ContextAccess,
  now: Readonly<Record<number, Role>> | null,
): { access: Repo.ContextAccess; asked: Reach.RolesBody[] } {
  const { context } = access;
  const asked: Reach.RolesBody[] = [];
  const roles: Repo.Ports["tenant"]["roles"] = (_t, body) => {
    asked.push(body);
    return now === null
      ? Promise.reject(new Error("no answer"))
      : Promise.resolve({
          roles: body.accounts.flatMap((accountId) => {
            const role = now[accountId];
            return role === undefined
              ? []
              : [{ repoId: 1001, accountId, role }];
          }),
        });
  };
  return {
    asked,
    access: {
      ...access,
      context: {
        ...context,
        ports: { ...context.ports, tenant: { ...context.ports.tenant, roles } },
      },
    },
  };
}

const reasonsNow = async (access: Repo.ContextAccess, n: number) => {
  const gate = MergeOps.gate(
    access,
    { ...merger, reviewers: await MergeReviewers.reviewersToMerge(access, n) },
    n,
  );
  return gate.blockers.map((b) => b.reason);
};

describe("a verdict whose giver's access changed since", () => {
  it("approves nothing and holds nothing back once they can't write, and says why", async () => {
    const out = await withCollab(async (base) => {
      const n = pull(base, { reviews: { ...REVIEWS, codeOwners: true } });
      review(base, n, PERSON, "write", "APPROVE");
      const still = tenant(base, { [PERSON]: "write" });
      const reader = tenant(base, { [PERSON]: "read" });
      const gone = tenant(base, {});
      const approved = {
        still: await reasonsNow(still.access, n),
        reader: await reasonsNow(reader.access, n),
        gone: await reasonsNow(gone.access, n),
      };
      const merged = await MergePath.merge(
        gone.access,
        { acting: merger.acting, bypass: false, paths: pathGate([]) },
        n,
        { method: "merge" },
      );
      review(base, n, PERSON, "write", "REQUEST_CHANGES");
      review(base, n, OTHER, "write", "APPROVE", [TEAM]);
      const held = {
        still: await reasonsNow(
          tenant(base, { [PERSON]: "write", [OTHER]: "write" }).access,
          n,
        ),
        gone: await reasonsNow(tenant(base, { [OTHER]: "write" }).access, n),
      };
      return { approved, merged, held, asked: still.asked };
    });
    const refused = ["approval required", "code owner review required"];
    expect(out.approved).toEqual({ still: [], reader: refused, gone: refused });
    expect(out.merged).toMatchObject({ ok: false, status: 405 });
    if (!out.merged.ok)
      expect(out.merged.blockers?.[0]?.hint).toMatch(
        /1 approval is by someone who no longer has write access, which doesn't count/,
      );
    expect(out.held).toEqual({ still: ["changes requested"], gone: [] });
    expect(out.asked).toEqual([
      { repos: [1001], accounts: [PERSON], judged: true, chains: [] },
    ]);
  });

  it("isn't made to count by write access given later", async () => {
    const out = await withCollab(async (base) => {
      const n = pull(base);
      review(base, n, PERSON, "read", "APPROVE");
      const t = tenant(base, { [PERSON]: "admin" });
      return { reasons: await reasonsNow(t.access, n), asked: t.asked };
    });
    expect(out).toEqual({ reasons: ["approval required"], asked: [] });
  });

  it("asks of an agent with the chain it reviewed with, and of nobody where no review is required", async () => {
    const out = await withCollab(async (base) => {
      const n = pull(base);
      clock += 1;
      PullsOps.submitReview(
        base,
        withAct(acting(OTHER, "write", PERSON), { chain: [PERSON] }),
        n,
        { event: "APPROVE" },
        clock,
      );
      const agent = tenant(base, { [OTHER]: "write" });
      await reasonsNow(agent.access, n);
      Rules.put(
        base.context.sql,
        "main",
        { ...Protection.MIGRATED, reviews: null, checks: null },
        OWNER,
        T0,
      );
      const none = tenant(base, null);
      return {
        asked: agent.asked[0]?.chains,
        free: await reasonsNow(none.access, n),
        none: none.asked.length,
      };
    });
    expect(out).toEqual({
      asked: [{ accountId: OTHER, chain: [PERSON] }],
      free: [],
      none: 0,
    });
  });

  it("makes the merge wait, and the page say so, while the Tenant doesn't answer", async () => {
    const out = await withCollab(async (base) => {
      const n = pull(base);
      review(base, n, PERSON, "write", "APPROVE");
      const { access } = tenant(base, null);
      const merge = await MergePath.merge(
        access,
        { acting: merger.acting, bypass: false, paths: pathGate([]) },
        n,
        { method: "merge" },
      ).then(
        () => null,
        (error: unknown) =>
          error instanceof HttpError ? [error.status, error.message] : null,
      );
      const reviewers = await MergeReviewers.reviewersToShow(access, n);
      const box = MergeOps.mergeBox(access, { ...merger, reviewers }, n);
      return {
        merge,
        canMerge: box.canMerge,
        reasons: box.gate.blockers.map((b) => b.reason),
      };
    });
    expect(out.merge?.[0]).toBe(503);
    expect(out.merge?.[1]).toMatch(/so it hasn't merged: try again/);
    expect(out.canMerge).toBe(false);
    expect(out.reasons).toContain("checking reviewers");
  });

  it("given while the merge runs, an approval doesn't count and a change request does", async () => {
    const out = await withCollab(async (base) => {
      const n = pull(base);
      review(base, n, PERSON, "write", "APPROVE");
      const { access } = tenant(base, { [PERSON]: "write", [OTHER]: "write" });
      const reviewers = await MergeReviewers.reviewersToMerge(access, n);
      const before = MergeOps.gate(access, { ...merger, reviewers }, n);
      review(base, n, OTHER, "write", "REQUEST_CHANGES");
      const after = MergeOps.gate(access, { ...merger, reviewers }, n);
      return [before, after].map((g) => g.blockers.map((b) => b.reason));
    });
    expect(out).toEqual([[], ["changes requested"]]);
  });
});
