// The decisions aspect: its rules (who may approve, hand on, take back), and its flows over real DO
// SQL: a review asked, handed on and given as the delegate; a merge approved turning on auto-merge
// that a new head stops; a take back kept and restored; a direct review settling its decision; a
// closed pull withdrawing them.
import { describe, expect, it } from "vitest";
import type * as Decisions from "../src/decisions/decisions.ts";
import * as DecisionsOps from "../src/decisions/decisions-ops.ts";
import * as DecisionsRules from "../src/decisions/decisions-rules.ts";
import * as DecisionsSql from "../src/decisions/decisions-sql.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as MergeActor from "../src/merge/merge-actor.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../src/merge-queue/merge-queue-path.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  thrown,
  withAct,
  onBranches,
  withCollab,
} from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
/** A fifth account, and an agent created by the pull's author (its chain holds AGENT). */
const FIFTH = 55;
const AUTHORS_AGENT = 77;

/** A pull by AGENT (owned by OWNER) from feature onto main. */
function openPull(access: Repo.ContextAccess): number {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
    A,
  );
  return PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Wrap the header",
        head: { ref: "feature", oid: B, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

function withSettings(
  access: Repo.ContextAccess,
  settings: Partial<Repo.Settings>,
): Repo.ContextAccess {
  const { context } = access;
  return {
    ...access,
    context: {
      ...context,
      entity: {
        ...context.entity,
        settings: { ...context.entity.settings, ...settings },
      },
    },
  };
}

const writer = (id: number): Issues.Acting => acting(id, "write");

/** An agent its author made, through AGENT. */
const AS_AGENT = withAct(acting(AUTHORS_AGENT, "write", OWNER), {
  chain: [AGENT, OWNER],
});

function only(access: Repo.ContextAccess, number: number): Decisions.Val {
  const open = DecisionsSql.selectOpen(access.context.sql, number);
  const d = open[0];
  if (d === undefined || open.length !== 1)
    throw new Error("expected one open decision, got " + String(open.length));
  return d;
}

describe("decisions: the rules", () => {
  const facts = (over: Partial<Decisions.Facts> = {}): Decisions.Facts => ({
    kind: "review",
    state: "open",
    askedOf: PERSON,
    holder: PERSON,
    chain: [],
    author: AGENT,
    ...over,
  });
  const who = (
    accountId: number,
    over: Partial<Decisions.Decider> = {},
  ): Decisions.Decider => ({
    actor: { accountId, ownerId: null },
    chain: [],
    role: "write",
    ...over,
  });

  it("the author never approves; an agent acting for them reviews as itself without counting, and never merges; the author's owner's counts", () => {
    const f = (holder: number): Decisions.Facts => facts({ holder });
    expect(
      DecisionsRules.canDecide(f(AGENT), who(AGENT), "approve"),
    ).toMatchObject({ ok: false, status: 403 });
    const owned = who(FIFTH, { actor: { accountId: FIFTH, ownerId: AGENT } });
    const chained = who(AUTHORS_AGENT, { chain: [AGENT, OWNER] });
    expect(DecisionsRules.canDecide(f(FIFTH), owned, "approve")).toMatchObject({
      ok: true,
      counts: false,
    });
    expect(
      DecisionsRules.canDecide(f(AUTHORS_AGENT), chained, "approve"),
    ).toMatchObject({ ok: true, counts: false });
    // A merge is githost's own: the author's whole side stays refused.
    expect(
      DecisionsRules.canDecide(
        facts({ kind: "merge", holder: AUTHORS_AGENT }),
        chained,
        "approve",
      ),
    ).toMatchObject({ ok: false, status: 403 });
    // OWNER owns the author (an agent): a person's review of their agent's work counts.
    expect(DecisionsRules.canDecide(f(OWNER), who(OWNER), "approve")).toEqual({
      ok: true,
      counts: true,
    });
    const delegated = facts({
      holder: AGENT,
      chain: [{ from: PERSON, to: AGENT }],
    });
    expect(
      DecisionsRules.canDecide(delegated, who(AGENT), "approve"),
    ).toMatchObject({
      ok: false,
      reason:
        "the author's side can't approve its own change, even when delegated",
    });
  });

  it("delegation never raises a role: a review's yes without write doesn't count, a merge's is refused", () => {
    expect(
      DecisionsRules.canDecide(
        facts(),
        who(PERSON, { role: "read" }),
        "approve",
      ),
    ).toMatchObject({ ok: true, counts: false });
    expect(
      DecisionsRules.canDecide(
        facts({ kind: "merge" }),
        who(PERSON, { role: "read" }),
        "approve",
      ),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      DecisionsRules.canDecide(
        facts({ kind: "ask", author: null }),
        who(PERSON, { role: null }),
        "approve",
      ),
    ).toEqual({ ok: true, counts: true });
  });

  it("hand-offs: only the holder, never to themselves or anyone who had it, at most three; take back by a delegator", () => {
    const d = facts({
      holder: OTHER,
      chain: [{ from: PERSON, to: OTHER }],
    });
    expect(DecisionsRules.canDecide(d, who(PERSON), "approve")).toMatchObject({
      status: 403,
    });
    expect(DecisionsRules.canDecide(d, who(OTHER), "delegate", OTHER).ok).toBe(
      false,
    );
    expect(DecisionsRules.canDecide(d, who(OTHER), "delegate", PERSON).ok).toBe(
      false,
    );
    expect(DecisionsRules.canDecide(d, who(OTHER), "delegate", FIFTH).ok).toBe(
      true,
    );
    // Never to the author: they can't decide it, so the hand would strand it.
    expect(
      DecisionsRules.canDecide(d, who(OTHER), "delegate", AGENT),
    ).toMatchObject({ ok: false, status: 422 });
    const full = facts({
      holder: 9,
      chain: [
        { from: PERSON, to: 7 },
        { from: 7, to: 8 },
        { from: 8, to: 9 },
      ],
    });
    expect(
      DecisionsRules.canDecide(full, who(9), "delegate", 10),
    ).toMatchObject({ ok: false, status: 422 });
    expect(DecisionsRules.canDecide(d, who(PERSON), "take_back").ok).toBe(true);
    expect(DecisionsRules.canDecide(d, who(OTHER), "take_back").ok).toBe(false);
    expect(
      DecisionsRules.canDecide(
        { ...d, state: "approved" },
        who(OTHER),
        "approve",
      ),
    ).toMatchObject({ status: 409 });
  });
});

describe("decisions: a review", () => {
  it("is asked of a requested reviewer, handed on (the request follows), and given as the delegate with the chain", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      PullsOps.requestReviewers(
        access,
        acting(OWNER, "admin"),
        { number: n, accounts: [PERSON], teams: [], mode: "add" },
        T0,
      );
      DecisionsOps.askReview(access, writer(OWNER), n, PERSON, T0);
      // Asked twice, it's the same decision.
      DecisionsOps.askReview(access, writer(OWNER), n, PERSON, T0);
      const asked = only(access, n);
      const mine = DecisionsOps.list(
        access,
        { state: "open", holder: PERSON, page: 1, perPage: 30 },
        writer(PERSON),
      );
      DecisionsOps.act(
        access,
        writer(PERSON),
        asked.id,
        { action: "delegate", to: OTHER, note: "you know the header" },
        T0 + 1,
      );
      const reviewers = PullsSql.selectReviewers(
        access.context.sql,
        n,
      ).accounts;
      const given = DecisionsOps.act(
        access,
        writer(OTHER),
        asked.id,
        { action: "approve" },
        T0 + 2,
      );
      const reviews = PullsSql.selectReviews(
        access.context.sql,
        1001,
        n,
        0,
        10,
      );
      return {
        asked,
        mine,
        reviewers,
        given,
        reviews,
        gate: MergeOps.gate(access, { acting: null, bypass: false }, n),
        events: eventTypes(access).filter((t) => t.startsWith("decisions.")),
        // Home's feed: the holder's Inbox follows each move (decisions-feed.ts).
        feed: access.context.sql
          .exec<{ dest: string; event: string }>(
            "SELECT dest, event FROM replication_out WHERE event LIKE '%inbox/decision%' ORDER BY dest, seq",
          )
          .toArray()
          .map((r) => {
            const d = (
              JSON.parse(r.event) as {
                decision: {
                  path: string;
                  open: boolean;
                  card: { kind: string; subject: unknown; handedBy: unknown };
                };
              }
            ).decision;
            return [
              r.dest.replace(/@\d+$/, ""),
              d.path,
              d.open,
              d.card.kind,
              d.card.subject,
              d.card.handedBy,
            ];
          }),
        // Who each decisions event tells by name: a review's holder hears through the request.
        tells: EventsSql.selectAfter(access.context.sql, 0, 1000)
          .filter((e) => e.type.startsWith("decisions."))
          .map((e) => [e.type, e.payload.tell]),
      };
    });
    expect(out.asked).toMatchObject({
      kind: "review",
      holder: PERSON,
      askedOf: PERSON,
    });
    expect(out.mine.total).toBe(1);
    expect(out.mine.items[0]?.viewer?.approve).toEqual({
      allowed: true,
      counts: true,
    });
    expect(out.reviewers).toEqual([OTHER]);
    expect(out.given).toMatchObject({
      state: "approved",
      counts: true,
      decidedBy: { accountId: OTHER },
      chain: [{ from: PERSON, to: OTHER, note: "you know the header" }],
    });
    const review = out.reviews.items.at(-1);
    expect(review).toMatchObject({ state: "APPROVED", delegatedBy: [PERSON] });
    expect(out.gate.approvals).toEqual([OTHER]);
    expect(out.events).toEqual([
      "decisions.asked",
      "decisions.delegated",
      "decisions.decided",
    ]);
    // Asked of PERSON, handed to OTHER (gone from PERSON's Inbox), approved (gone from OTHER's):
    // each Inbox's stream in its own order.
    const at = "decision/" + String(out.asked.id);
    const pull = { kind: "pull", number: out.asked.subject };
    expect(out.feed).toEqual([
      ["inbox:" + String(PERSON), at, true, "review", pull, null],
      ["inbox:" + String(PERSON), at, false, "review", pull, null],
      ["inbox:" + String(OTHER), at, true, "review", pull, PERSON],
      ["inbox:" + String(OTHER), at, false, "review", pull, PERSON],
    ]);
    expect(out.tells.slice(0, 2)).toEqual([
      ["decisions.asked", []],
      ["decisions.delegated", [{ accountId: OWNER, reason: "state_change" }]],
    ]);
  });

  it("keeps an author's agent's review as its own, handed to it or given directly, and nothing of theirs counts at the gate", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      DecisionsOps.askReview(access, writer(OWNER), n, PERSON, T0);
      const d = only(access, n);
      const toAuthor = thrown(() =>
        DecisionsOps.act(
          access,
          writer(PERSON),
          d.id,
          { action: "delegate", to: AGENT },
          T0 + 1,
        ),
      );
      // An agent the author created can't be told apart when it's named: it's refused deciding.
      DecisionsOps.act(
        access,
        writer(PERSON),
        d.id,
        { action: "delegate", to: AUTHORS_AGENT },
        T0 + 1,
      );
      const decided = DecisionsOps.act(
        access,
        AS_AGENT,
        d.id,
        { action: "approve" },
        T0 + 2,
      );
      // Kept as the approval it was, by that agent, as a direct one is (rev-git).
      const verdict = PullsSql.selectVerdicts(access.context.sql, n).map(
        (v) => [v.authorId, v.state],
      );
      // A review given directly by an agent the author created: kept as its own too.
      const direct = PullsOps.submitReview(
        access,
        AS_AGENT,
        n,
        { event: "APPROVE" },
        T0 + 3,
      );
      return {
        toAuthor,
        decided: decided.state,
        verdict,
        direct: direct.state,
        approvals: MergeOps.gate(access, { acting: null, bypass: false }, n)
          .approvals,
      };
    });
    expect(out.toAuthor).toMatchObject({ status: 422 });
    expect(out.toAuthor.message).toMatch(/author can't decide/);
    expect(out.decided).toBe("approved");
    expect(out.verdict).toEqual([[AUTHORS_AGENT, "APPROVED"]]);
    expect(out.direct).toBe("APPROVED");
    expect(out.approvals).toEqual([]);
  });

  it("a review submitted directly settles its decision; feedback through a decision is a change request and needs a note", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      DecisionsOps.askReview(access, writer(OWNER), n, PERSON, T0);
      DecisionsOps.askReview(access, writer(OWNER), n, OTHER, T0);
      const [forPerson, forOther] = DecisionsSql.selectOpen(
        access.context.sql,
        n,
      );
      if (forPerson === undefined || forOther === undefined)
        throw new Error("two decisions");
      PullsOps.submitReview(
        access,
        writer(PERSON),
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      DecisionsOps.settleBy(access, writer(PERSON), n, "APPROVED", T0 + 1);
      const noNote = thrown(() =>
        DecisionsOps.act(
          access,
          writer(OTHER),
          forOther.id,
          { action: "feedback" },
          T0 + 2,
        ),
      );
      DecisionsOps.act(
        access,
        writer(OTHER),
        forOther.id,
        { action: "feedback", note: "split the header change out" },
        T0 + 2,
      );
      return {
        settled: DecisionsSql.select(access.context.sql, forPerson.id),
        noNote,
        decision: PullsSql.selectRow(access.context.sql, n)?.decision,
      };
    });
    expect(out.settled).toMatchObject({
      state: "approved",
      decidedBy: { accountId: PERSON },
    });
    expect(out.noNote.status).toBe(422);
    expect(out.decision).toBe("changes_requested");
  });

  it("a take back drops the hops after the one taking it, keeps the prior as a version, and a restore puts it back", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      DecisionsOps.askReview(access, writer(OWNER), n, PERSON, T0);
      const d = only(access, n);
      DecisionsOps.act(
        access,
        writer(PERSON),
        d.id,
        { action: "delegate", to: OTHER },
        T0 + 1,
      );
      DecisionsOps.act(
        access,
        writer(OTHER),
        d.id,
        { action: "delegate", to: FIFTH },
        T0 + 2,
      );
      const back = DecisionsOps.act(
        access,
        writer(PERSON),
        d.id,
        { action: "take_back" },
        T0 + 3,
      );
      const reviewers = PullsSql.selectReviewers(
        access.context.sql,
        n,
      ).accounts;
      const versions = DecisionsOps.versions(access, writer(PERSON), d.id, {
        limit: 10,
      });
      const hidden = thrown(() =>
        DecisionsOps.versions(access, writer(123), d.id, { limit: 10 }),
      );
      const latest = versions[0];
      if (latest === undefined) throw new Error("a version");
      const restored = DecisionsOps.restore(
        access,
        writer(PERSON),
        d.id,
        latest.version,
        T0 + 4,
      );
      return { back, reviewers, versions, hidden, restored };
    });
    expect(out.back).toMatchObject({ holder: PERSON, chain: [] });
    expect(out.reviewers).toEqual([PERSON]);
    expect(out.versions.map((v) => v.reason)).toEqual([
      "take back",
      "delegate",
      "delegate",
    ]);
    expect(out.hidden.status).toBe(404);
    expect(out.restored).toMatchObject({
      holder: FIFTH,
      chain: [
        { from: PERSON, to: OTHER },
        { from: OTHER, to: FIFTH },
      ],
    });
  });

  it("closing the pull withdraws its open decisions and tells their holders", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      DecisionsOps.askReview(access, writer(OWNER), n, PERSON, T0);
      DecisionsOps.ask(
        access,
        writer(OWNER),
        {
          kind: "ask",
          subject: n,
          askedOf: OTHER,
          question: "Ship it before the freeze?",
        },
        T0,
      );
      DecisionsOps.withdraw(access, writer(OWNER), n, null, T0 + 1);
      return {
        open: DecisionsSql.selectOpen(access.context.sql, n).length,
        states: DecisionsSql.list(access.context.sql, {
          state: "all",
          page: 1,
          perPage: 10,
        }).items.map((d) => d.state),
        withdrawn: eventTypes(access).filter((t) => t === "decisions.withdrawn")
          .length,
      };
    });
    expect(out.open).toBe(0);
    expect(out.states).toEqual(["taken_back", "taken_back"]);
    expect(out.withdrawn).toBe(2);
  });
});

describe("decisions: a merge", () => {
  it("approved by a writer turns on auto-merge for the head approved; a new head reopens it and auto-merge waits", async () => {
    const out = await withCollab(async (plain) => {
      const access = withSettings(plain, { allowAutoMerge: true });
      const n = openPull(access);
      const asked = DecisionsOps.ask(
        access,
        writer(OWNER),
        { kind: "merge", subject: n, askedOf: PERSON, question: null },
        T0,
      );
      const reader = thrown(() =>
        DecisionsOps.act(
          access,
          acting(PERSON, "read"),
          asked.id,
          { action: "approve" },
          T0 + 1,
        ),
      );
      const approved = DecisionsOps.act(
        access,
        writer(PERSON),
        asked.id,
        { action: "approve" },
        T0 + 1,
      );
      const auto = MergeSql.selectAutoMerge(access.context.sql, n);
      const linked = MergeSql.selectAutoMergeDecision(access.context.sql, n);
      const holdsBefore = DecisionsOps.autoMergeHolds(access, n);
      MergeQueueOps.headMoved(
        access,
        MergeQueuePath.unwiredPath,
        // The enabler pushes, so auto-merge stays on: only the decision stops it.
        writer(PERSON),
        {
          number: n,
          head: C,
          base: A,
          forced: false,
          pastPaths: false,
          changedPaths: [],
          keepApprovals: false,
          act: writer(PERSON).act,
        },
        T0 + 2,
      );
      // An attempt that waits on the decision is cleared, so a re-approval can queue the next.
      MergeSql.markAttempt(access.context.sql, n, T0 + 3);
      await MergeActor.receive(
        { context: access.context },
        { type: "merge/auto", number: n },
      );
      const attemptCleared = MergeSql.markAttempt(
        access.context.sql,
        n,
        T0 + 4,
      );
      return {
        attemptCleared,
        reader,
        approved,
        auto,
        linked,
        holdsBefore,
        reopened: DecisionsSql.select(access.context.sql, asked.id),
        stillOn: MergeSql.selectAutoMerge(access.context.sql, n) !== null,
        holdsAfter: DecisionsOps.autoMergeHolds(access, n),
      };
    });
    expect(out.reader.status).toBe(403);
    expect(out.approved).toMatchObject({
      state: "approved",
      counts: true,
      head: B,
    });
    expect(out.auto?.enabledBy.accountId).toBe(PERSON);
    expect(out.linked).toBe(out.approved.id);
    expect(out.holdsBefore).toBe(true);
    expect(out.reopened).toMatchObject({
      state: "open",
      head: null,
      decidedBy: null,
    });
    expect(out.stillOn).toBe(true);
    expect(out.holdsAfter).toBe(false);
    expect(out.attemptCleared).toBe(true);
  });

  it("is asked only on an open pull request, and an ask needs a question", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      return {
        noQuestion: thrown(() =>
          DecisionsOps.ask(
            access,
            writer(OWNER),
            { kind: "ask", subject: n, askedOf: PERSON, question: " " },
            T0,
          ),
        ),
        missing: thrown(() =>
          DecisionsOps.ask(
            access,
            writer(OWNER),
            { kind: "merge", subject: 99, askedOf: PERSON, question: null },
            T0,
          ),
        ),
      };
    });
    expect(out.noQuestion.status).toBe(422);
    expect(out.missing.status).toBe(404);
  });
});

describe("decisions: a pull's base", () => {
  it("reopens an approved merge decision when the base changes, so its auto-merge no longer holds", async () => {
    const out = await withCollab((plain) => {
      const access = withSettings(plain, { allowAutoMerge: true });
      const n = openPull(access);
      const asked = DecisionsOps.ask(
        access,
        writer(OWNER),
        { kind: "merge", subject: n, askedOf: PERSON, question: null },
        T0,
      );
      DecisionsOps.act(
        access,
        writer(PERSON),
        asked.id,
        { action: "approve" },
        T0 + 1,
      );
      MergeQueueOps.pullEdited(
        access,
        MergeQueuePath.unwiredPath,
        n,
        { baseBy: PERSON },
        "dev",
        T0 + 2,
      );
      return {
        state: DecisionsSql.select(access.context.sql, asked.id)?.state,
        holds: DecisionsOps.autoMergeHolds(access, n),
      };
    });
    expect(out).toEqual({ state: "open", holds: false });
  });

  it("refuses a review decision's approval by someone held to other branches, and keeps their feedback as a comment", async () => {
    const out = await withCollab((access) => {
      const n = openPull(access);
      const held: Issues.Acting = onBranches(writer(PERSON), [["dev"]]);
      DecisionsOps.askReview(access, writer(OWNER), n, PERSON, T0);
      const asked = only(access, n);
      const approve = thrown(() =>
        DecisionsOps.act(access, held, asked.id, { action: "approve" }, T0 + 1),
      ).status;
      DecisionsOps.act(
        access,
        held,
        asked.id,
        { action: "feedback", note: "Split it." },
        T0 + 2,
      );
      return {
        approve,
        reviews: PullsSql.selectReviews(
          access.context.sql,
          1001,
          n,
          0,
          10,
        ).items.map((r) => r.state),
      };
    });
    expect(out).toEqual({ approve: 403, reviews: ["COMMENTED"] });
  });
});
