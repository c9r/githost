// The decisions aspect's ops (ported from the gateway's repo/decisions.ts and its effects in
// repo.ts). Everything here is synchronous SQL in the caller's transaction: asking, handing on and
// deciding cost no subrequest. The rules are decisions-rules.ts's; what deciding does to the thing
// decided (a review submitted as the decider, a requested reviewer swapped, auto-merge turned on
// for the approved head) happens here, in the act's own transaction.
//
// pulls and issues call the hooks (askReview, withdraw, settleBy, changed) from their routes'
// transactions, so neither imports this module and nothing cycles.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import {
  listVersions,
  readVersion,
  recordVersion,
  RESTORE_WINDOW_MS,
  sweepVersions,
} from "@githost/lib/versions";
import * as RecordEvent from "../events/record.ts";
import type * as Events from "../events/events.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import type * as Notify from "../notify/notify.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Actions from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as Decisions from "./decisions.ts";
import * as DecisionsRules from "./decisions-rules.ts";
import * as DecisionsFeed from "./decisions-feed.ts";
import * as DecisionsSql from "./decisions-sql.ts";

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

const notFound = (what: string): never => fail(404, "not-found", what);
const invalid = (message: string): never => fail(422, "validation", message);

/** The rules' view of a caller, from what can() answered (the route's Acting). */
function deciderOf(acting: Issues.Acting): Decisions.Decider {
  return {
    actor: acting.actor,
    chain: acting.act.chain,
    role: acting.role,
  };
}

const thingOf = (id: number): string => "decision/" + String(id);

// ---- versions ----

/** What a version keeps of a decision: what an act changes, so a restore puts it back. */
type Restorable = Pick<
  Decisions.Val,
  | "state"
  | "holder"
  | "chain"
  | "decidedBy"
  | "decidedAt"
  | "note"
  | "counts"
  | "head"
>;

function restorableOf(d: Decisions.Val): Restorable {
  return {
    state: d.state,
    holder: d.holder,
    chain: d.chain,
    decidedBy: d.decidedBy,
    decidedAt: d.decidedAt,
    note: d.note,
    counts: d.counts,
    head: d.head,
  };
}

/** Keep `d` as it was before a change, in this transaction, and arm the sweep. */
function keep(
  access: Repo.ContextAccess,
  by: Repo.Actor | null,
  d: Decisions.Val,
  reason: string,
  now: number,
): void {
  const { sql } = access.context;
  const kept = recordVersion(sql, DecisionsSql.VERSIONS_TABLE, {
    thingId: thingOf(d.id),
    prior: JSON.stringify(restorableOf(d)),
    actor: by?.accountId,
    reason,
    at: now,
  });
  StoredSql.addStoredBytes(sql, kept.bytes);
  const due = now + RESTORE_WINDOW_MS;
  if (DecisionsSql.armSweep(sql, due))
    QueueSql.enqueue(
      sql,
      { type: "decisions/sweep" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

// ---- telling ----

type Told = { readonly accountId: number; readonly reason: string };

type Action = Extract<Issues.EventData, { event: "decision" }>["action"];

const EVENT_OF: Readonly<Record<Action, Events.Type>> = {
  asked: "decisions.asked",
  delegated: "decisions.delegated",
  taken_back: "decisions.taken_back",
  decided: "decisions.decided",
  reopened: "decisions.reopened",
  withdrawn: "decisions.withdrawn",
  restored: "decisions.restored",
};

/** Who moved a decision, and their act; null for githost itself. */
type Decider = Pick<Issues.Acting, "actor" | "act">;

/**
 * A decision moved: its Repo event (whom it tells, by name), its holder's Inbox card
 * (decisions-feed.ts) and, for one on an issue or pull request, its timeline item. A run's decision has no timeline: its run is the place it shows.
 */
function said(
  access: Repo.ContextAccess,
  by: Decider | null,
  d: Decisions.Val,
  action: Action,
  from: Repo.AccountId | null,
  tell: readonly Told[],
  now: number,
): void {
  const { sql } = access.context;
  const outcome =
    d.state === "approved" || d.state === "feedback" ? d.state : null;
  const isRun = d.kind === "run_approval";
  const isPull =
    !isRun && (IssuesSql.selectRow(sql, d.subject)?.isPull ?? 0) !== 0;
  const kind = isRun ? "run" : isPull ? "pull" : "issue";
  const subject: Events.Subject = { kind, id: String(d.subject) };
  // Home's decisions asked of you: the holder's Inbox follows the move.
  DecisionsFeed.moved(access.context, d, kind, now);
  RecordEvent.event(
    access.context,
    {
      type: EVENT_OF[action],
      actor: by?.actor ?? null,
      subject,
      payload: {
        decision: d.id,
        kind: d.kind,
        holder: d.holder,
        askedBy: d.askedBy.accountId,
        // Never a note: the decision is read for its words (events/words.ts).
        chain: d.chain.map((h) => ({ from: h.from, to: h.to })),
        from,
        outcome,
        counts: d.counts,
        tell: tell.map((t) => ({ accountId: t.accountId, reason: t.reason })),
      },
    },
    now,
    { act: by === null ? Acts.NOBODY : ActsSql.put(sql, by.act) },
  );
  if (!isRun)
    IssuesSql.insertEvent(
      sql,
      d.subject,
      by?.actor ?? null,
      {
        event: "decision",
        decision: d.id,
        action,
        kind: d.kind,
        holder: d.holder,
        from,
        outcome,
      },
      now,
    );
}

/** Each delegator, told the decision they handed on moved. */
const delegators = (d: Decisions.Val): Told[] =>
  d.chain.map((h) => ({ accountId: h.from, reason: "delegated" }));

// ---- reading ----

/** Accounts offered as delegates: the pull's requested reviewers (no subrequest). */
function candidatesOf(
  access: Repo.ContextAccess,
  d: Decisions.Val,
): readonly Repo.AccountId[] {
  if (d.kind === "run_approval") return [];
  return PullsSql.selectReviewers(access.context.sql, d.subject).accounts;
}

function readOf(
  access: Repo.ContextAccess,
  d: Decisions.Val,
  who: Issues.Acting | null,
): Decisions.Read {
  return {
    ...d,
    viewer:
      who === null
        ? null
        : DecisionsRules.viewerOf(d, deciderOf(who), candidatesOf(access, d)),
  };
}

/** GET /decisions/:id. */
function read(
  access: Repo.ContextAccess,
  id: number,
  who: Issues.Acting | null,
): Decisions.Read {
  const d =
    DecisionsSql.select(access.context.sql, id) ??
    notFound("decision " + String(id) + " not found");
  return readOf(access, d, who);
}

/** GET /decisions: a page, most recently changed first, each with what the caller may do. */
function list(
  access: Repo.ContextAccess,
  filter: Decisions.List,
  who: Issues.Acting | null,
): Decisions.Page {
  const page = DecisionsSql.list(access.context.sql, filter);
  return {
    items: page.items.map((d) => readOf(access, d, who)),
    total: page.total,
    version: page.version,
  };
}

// ---- asking ----

interface AskInternal {
  readonly kind: Decisions.Kind;
  readonly subject: number;
  readonly ref: string | null;
  readonly title: string;
  readonly question: string | null;
  readonly askedBy: Repo.Actor;
  /** The act that asks it. */
  readonly act: Acts.Def;
  readonly askedOf: Repo.AccountId;
  readonly author: Repo.Actor | null;
}

/** Put a decision to `askedOf`; the same open question to the same account is asked once. */
function askAt(
  access: Repo.ContextAccess,
  q: AskInternal,
  now: number,
): Decisions.Val {
  const { sql } = access.context;
  const dup = DecisionsSql.selectDuplicate(
    sql,
    q.kind,
    q.subject,
    q.askedOf,
    q.question,
  );
  if (dup !== undefined) return dup;
  if (
    q.kind !== "run_approval" &&
    DecisionsSql.countOpen(sql, q.subject) >= Decisions.MAX_OPEN_PER_SUBJECT
  )
    invalid(
      `at most ${String(Decisions.MAX_OPEN_PER_SUBJECT)} open decisions on one issue or pull request`,
    );
  const id = DecisionsSql.insert(sql, { ...q, at: now });
  const d =
    DecisionsSql.select(sql, id) ?? fail(500, "internal", "decision lost");
  said(
    access,
    { actor: q.askedBy, act: q.act },
    d,
    "asked",
    null,
    // A review's holder is told by the request itself (pulls.review_requested), not twice.
    d.kind === "review" ? [] : [{ accountId: d.holder, reason: "mention" }],
    now,
  );
  return d;
}

/**
 * POST /decisions: ask an account to decide (a free-form ask on an issue or pull request, or a
 * merge of an open pull request). Reviews are asked by requesting a reviewer, runs by ci.
 */
function ask(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  input: Decisions.Ask,
  now: number,
): Decisions.Read {
  const question = input.question?.trim() ?? "";
  if (question.length > Decisions.QUESTION_CHARS)
    invalid(
      `a question is at most ${String(Decisions.QUESTION_CHARS)} characters`,
    );
  const { context } = access;
  return context.storage.transactionSync(() => {
    const { sql } = context;
    const issue =
      IssuesSql.selectRow(sql, input.subject) ??
      notFound("issue or pull request " + String(input.subject) + " not found");
    const pull =
      issue.isPull !== 0 ? PullsSql.selectRow(sql, input.subject) : undefined;
    if (input.kind === "ask" && question === "")
      invalid("an ask needs a question");
    if (
      input.kind === "merge" &&
      (pull === undefined || pull.mergedAt !== null || issue.state !== "open")
    )
      invalid("a merge decision is asked on an open pull request");
    const d = askAt(
      access,
      {
        kind: input.kind,
        subject: input.subject,
        ref: pull?.baseRef ?? null,
        title: issue.title,
        question: question === "" ? null : question,
        askedBy: acting.actor,
        act: acting.act,
        askedOf: input.askedOf,
        author:
          input.kind === "merge"
            ? { accountId: issue.authorId, ownerId: issue.authorOwnerId }
            : null,
      },
      now,
    );
    return readOf(access, d, acting);
  });
}

// ---- acting ----

/**
 * POST /decisions/:id: approve, give feedback, hand on or take back, as the rules allow; then
 * what that does to the thing decided, in the same transaction. A run's approval is given on the
 * run itself (ci), which settles its decision.
 */
function act(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  id: number,
  input: Decisions.ActInput,
  now: number,
  /** The members of the teams the note mentions (NotifyTeams.expand). */
  teamMentions?: Notify.TeamMentions,
): Decisions.Read {
  const note = input.note?.trim() ?? "";
  if (note.length > Decisions.NOTE_CHARS)
    invalid(`a note is at most ${String(Decisions.NOTE_CHARS)} characters`);
  const { context } = access;
  return context.storage.transactionSync(() => {
    const { sql } = context;
    const d =
      DecisionsSql.select(sql, id) ??
      notFound("decision " + String(id) + " not found");
    if (d.kind === "run_approval" && input.action === "approve")
      fail(
        409,
        "conflict",
        `approve the run itself: POST /actions/runs/${String(d.subject)}/approve settles this decision`,
      );
    const to =
      input.action !== "delegate"
        ? undefined
        : input.to === "asker"
          ? d.askedBy.accountId
          : input.to;
    if (input.action === "delegate" && to === undefined)
      invalid('delegate: name who decides (to), or "asker"');
    const who = deciderOf(acting);
    const res = DecisionsRules.canDecide(
      DecisionsRules.factsOf(d),
      who,
      input.action,
      to,
    );
    if (!res.ok)
      fail(
        res.status,
        res.status === 409
          ? "conflict"
          : res.status === 403
            ? "forbidden"
            : "validation",
        res.reason,
      );
    const me = acting.actor.accountId;
    const noted = note === "" ? null : note;
    switch (input.action) {
      case "delegate": {
        if (to === undefined) return invalid("delegate: name who decides");
        keep(access, acting.actor, d, "delegate", now);
        DecisionsSql.insertHop(sql, d.id, d.chain.length + 1, {
          from: me,
          to,
          note: noted,
          at: now,
        });
        const after = mustSelect(access, d.id);
        said(
          access,
          acting,
          after,
          "delegated",
          d.holder,
          [
            // A review's delegate is told by the swapped request (pulls.review_requested).
            ...(d.kind === "review"
              ? []
              : [{ accountId: to, reason: "delegated" as const }]),
            { accountId: d.askedBy.accountId, reason: "state_change" },
          ],
          now,
        );
        if (d.kind === "review")
          PullsOps.swapReviewer(access, acting, d.subject, d.holder, to, now);
        return readOf(access, after, acting);
      }
      case "take_back": {
        // Back to the one taking it back: the hops from theirs on go (kept in the version).
        keep(access, acting.actor, d, "take back", now);
        const mine = d.chain.findIndex((h) => h.from === me);
        DecisionsSql.deleteHopsAfter(sql, d.id, mine);
        DecisionsSql.setHolder(sql, d.id, me, noted, now);
        const after = mustSelect(access, d.id);
        said(
          access,
          acting,
          after,
          "taken_back",
          d.holder,
          [{ accountId: d.holder, reason: "delegated" }],
          now,
        );
        if (d.kind === "review")
          PullsOps.swapReviewer(access, acting, d.subject, d.holder, me, now);
        return readOf(access, after, acting);
      }
      case "approve":
      case "feedback": {
        const outcome = input.action === "approve" ? "approved" : "feedback";
        if (outcome === "feedback" && noted === null)
          invalid("feedback needs a note: say what should change");
        keep(access, acting.actor, d, outcome, now);
        DecisionsSql.decide(
          sql,
          d.id,
          outcome,
          acting.actor,
          noted,
          outcome === "approved" ? res.counts : null,
          now,
        );
        decided(access, acting, mustSelect(access, d.id), res, now, {
          mentions: input.mentions,
          teamMentions,
        });
        const after = mustSelect(access, d.id);
        said(
          access,
          acting,
          after,
          "decided",
          null,
          [
            { accountId: d.askedBy.accountId, reason: "state_change" },
            ...delegators(after),
          ],
          now,
        );
        return readOf(access, after, acting);
      }
    }
  });
}

function mustSelect(access: Repo.ContextAccess, id: number): Decisions.Val {
  return (
    DecisionsSql.select(access.context.sql, id) ??
    fail(500, "internal", "decision lost")
  );
}

/** Whether `action` on decision `id` submits a review, whose body is the act's note. */
function reviews(
  access: Repo.ContextAccess,
  id: number,
  action: Decisions.Act,
): boolean {
  return (
    (action === "approve" || action === "feedback") &&
    DecisionsSql.select(access.context.sql, id)?.kind === "review"
  );
}

/**
 * What a decision's outcome does to the thing decided. A review: the review itself, as the
 * decider, marked with who handed it on (an approval that doesn't count is a comment; feedback is
 * a change request with write, else a comment). A merge approved, counting: auto-merge as the
 * decider for the head approved, which merges only while the decision holds (merge/auto).
 */
function decided(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  d: Decisions.Val,
  res: Extract<Decisions.DecideResult, { ok: true }>,
  now: number,
  /** Whom its note mentions: the review carries the note, so it tells them. */
  named: {
    readonly mentions: readonly Repo.AccountId[] | undefined;
    readonly teamMentions: Notify.TeamMentions | undefined;
  },
): void {
  const { sql } = access.context;
  if (d.kind === "merge" && d.state === "approved" && res.counts) {
    const head = PullsSql.selectRow(sql, d.subject)?.headOid ?? null;
    DecisionsSql.setHead(sql, d.id, head);
    MergeOps.enableAutoMerge(
      access,
      acting,
      d.subject,
      { method: "merge" },
      now,
    );
    MergeSql.setAutoMergeDecision(sql, d.subject, d.id);
    return;
  }
  if (d.kind !== "review") return;
  // A change request is a verdict, so it takes the base's branch too; outside it, it's a comment.
  const base = PullsSql.selectRow(sql, d.subject)?.baseRef;
  const write =
    IssuesOps.atLeast(acting, "write") &&
    base !== undefined &&
    PullsOps.mayJudge(acting, base);
  // An approval stands as one wherever its reviewer could give one directly: an agent acting for the
  // author's is kept as an approval and the gate doesn't count it (merge-gate's actingFor). Without
  // write it's a comment, with why.
  const event: Pulls.ReviewVerdict =
    d.state === "approved"
      ? res.counts || write
        ? "APPROVE"
        : "COMMENT"
      : write
        ? "REQUEST_CHANGES"
        : "COMMENT";
  const body = d.note ?? (event === "COMMENT" ? res.reason : undefined) ?? "";
  PullsOps.submitReview(
    access,
    acting,
    d.subject,
    { event, body, mentions: named.mentions },
    now,
    d.chain.map((h) => h.from),
    named.teamMentions,
  );
  MergeOps.reconsider(access, d.subject, now);
}

// ---- what pulls and issues call ----

/** A reviewer was requested on pull `number` (its route, in its transaction): ask them. */
function askReview(
  access: Repo.ContextAccess,
  by: Decider,
  number: number,
  reviewer: Repo.AccountId,
  now: number,
): void {
  const { sql } = access.context;
  const issue = IssuesSql.selectRow(sql, number);
  const pull = PullsSql.selectRow(sql, number);
  if (issue === undefined || pull === undefined) return;
  askAt(
    access,
    {
      kind: "review",
      subject: number,
      ref: pull.baseRef,
      title: issue.title,
      question: null,
      askedBy: by.actor,
      act: by.act,
      askedOf: reviewer,
      author: { accountId: issue.authorId, ownerId: issue.authorOwnerId },
    },
    now,
  );
}

/**
 * Withdraw open decisions on `number`: the review decisions `reviewer` holds (their request was
 * removed), or (reviewer null) every one but a run's (the item closed). Each is kept and told.
 */
function withdraw(
  access: Repo.ContextAccess,
  by: Decider | null,
  number: number,
  reviewer: Repo.AccountId | null,
  now: number,
): void {
  const { sql } = access.context;
  const open = DecisionsSql.selectOpen(
    sql,
    number,
    reviewer === null
      ? { kinds: ["review", "merge", "ask"] }
      : { kinds: ["review"], holder: reviewer },
  );
  for (const d of open) {
    keep(access, by?.actor ?? null, d, "withdrawn", now);
    if (!DecisionsSql.withdraw(sql, d.id, now)) continue;
    said(
      access,
      by,
      mustSelect(access, d.id),
      "withdrawn",
      null,
      [{ accountId: d.holder, reason: "state_change" }],
      now,
    );
  }
}

/**
 * A review submitted directly (not through its decision) answers the reviewer's open review
 * decisions on the pull, under the same rules: an approval as approved, a change request as
 * feedback. A comment answers nothing.
 */
function settleBy(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  verdict: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED",
  now: number,
): void {
  if (verdict === "COMMENTED") return;
  const { sql } = access.context;
  const outcome = verdict === "APPROVED" ? "approved" : "feedback";
  const who = deciderOf(acting);
  for (const d of DecisionsSql.selectOpen(sql, number, {
    kinds: ["review"],
    holder: acting.actor.accountId,
  })) {
    const res = DecisionsRules.canDecide(
      DecisionsRules.factsOf(d),
      who,
      outcome === "approved" ? "approve" : "feedback",
    );
    if (!res.ok) continue;
    keep(access, acting.actor, d, outcome, now);
    DecisionsSql.decide(
      sql,
      d.id,
      outcome,
      acting.actor,
      null,
      outcome === "approved" ? res.counts : null,
      now,
    );
    const after = mustSelect(access, d.id);
    said(
      access,
      acting,
      after,
      "decided",
      null,
      [
        { accountId: d.askedBy.accountId, reason: "state_change" },
        ...delegators(after),
      ],
      now,
    );
  }
}

/**
 * A new head or base on pull `number`: an approved merge decision opens again (it approved another
 * change). `why` is kept with it.
 */
function changed(
  access: Repo.ContextAccess,
  number: number,
  why: "the head moved" | "the base changed",
  now: number,
): void {
  const { sql } = access.context;
  for (const d of DecisionsSql.selectApprovedMerges(sql, number)) {
    keep(access, null, d, "reopened: " + why, now);
    if (!DecisionsSql.reopen(sql, d.id, now)) continue;
    said(
      access,
      null,
      mustSelect(access, d.id),
      "reopened",
      null,
      [{ accountId: d.holder, reason: "state_change" }],
      now,
    );
  }
}

/**
 * Does the merge decision behind pull `number`'s auto-merge still hold? True when auto-merge was
 * turned on directly; otherwise the decision is approved, for the pull's head now, by someone the
 * rules still let approve it (as a writer: MergePath judges the decider's access when it merges).
 */
function autoMergeHolds(access: Repo.ContextAccess, number: number): boolean {
  const { sql } = access.context;
  const id = MergeSql.selectAutoMergeDecision(sql, number);
  if (id === null) return true;
  const d = DecisionsSql.select(sql, id);
  const head = PullsSql.selectRow(sql, number)?.headOid;
  if (
    d === undefined ||
    d.state !== "approved" ||
    d.decidedBy === null ||
    d.head === null ||
    head === undefined ||
    !ProvenanceSql.sameCode(sql, d.head, head)
  )
    return false;
  return DecisionsRules.canDecide(
    {
      ...DecisionsRules.factsOf(d),
      state: "open",
      holder: d.decidedBy.accountId,
    },
    { actor: d.decidedBy, chain: [], role: "write" },
    "approve",
  ).ok;
}

// ---- run approvals (ci calls these in its transaction) ----

/** A run waits for approval: ask `askedOf` (ci picks whom, and says whose change it is). */
function askRunApproval(
  access: Repo.ContextAccess,
  run: { readonly id: number; readonly title: string },
  change: Decisions.RunChange,
  askedOf: Repo.AccountId,
  now: number,
): void {
  askAt(
    access,
    {
      kind: "run_approval",
      subject: run.id,
      ref: change.ref,
      title: run.title,
      question: null,
      askedBy: change.askedBy,
      act: change.act,
      askedOf,
      author: change.author,
    },
    now,
  );
}

/**
 * Someone approves a held run (ci's approve route; it checked write). Refused for the side of the
 * change's `author` (null: no one's), delegated or not; otherwise the run's open approval decisions are settled by
 * them. The refusal's reason, or null.
 */
function approveRun(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  runId: number,
  author: Repo.AccountId | null,
  now: number,
): string | null {
  const { sql } = access.context;
  const who = deciderOf(acting);
  if (DecisionsRules.isAuthorish(who, author))
    return "whoever made the change (or their own agent) can't approve its run";
  for (const d of DecisionsSql.selectOpen(sql, runId, {
    kinds: ["run_approval"],
  })) {
    // The holder decides as itself, its chain recorded; any other writer answers it directly.
    const facts = DecisionsRules.factsOf(d);
    const asHolder = d.holder === acting.actor.accountId;
    const res = DecisionsRules.canDecide(
      asHolder
        ? facts
        : { ...facts, holder: acting.actor.accountId, chain: [] },
      { ...who, role: "write" },
      "approve",
    );
    if (!res.ok) continue;
    keep(access, acting.actor, d, "approved", now);
    DecisionsSql.decide(sql, d.id, "approved", acting.actor, null, true, now);
    const after = mustSelect(access, d.id);
    said(
      access,
      acting,
      after,
      "decided",
      null,
      [
        { accountId: d.askedBy.accountId, reason: "state_change" },
        ...delegators(after),
      ],
      now,
    );
  }
  return null;
}

// ---- history ----

/** May `acting` read (and restore) decision `d`'s history: anyone it was asked of, handed to or by, or a maintainer. */
function mayReadHistory(acting: Issues.Acting, d: Decisions.Val): boolean {
  const me = acting.actor.accountId;
  return (
    IssuesOps.atLeast(acting, "maintain") ||
    d.askedBy.accountId === me ||
    d.askedOf === me ||
    d.holder === me ||
    d.chain.some((h) => h.from === me || h.to === me) ||
    d.decidedBy?.accountId === me
  );
}

/** GET /decisions/:id/versions: its prior versions, newest first (404 to anyone else). */
function versions(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  id: number,
  page: { readonly before?: number | undefined; readonly limit: number },
): ReturnType<typeof listVersions> {
  const d = DecisionsSql.select(access.context.sql, id);
  if (d === undefined || !mayReadHistory(acting, d))
    notFound("decision " + String(id) + " not found");
  return listVersions(
    access.context.sql,
    DecisionsSql.VERSIONS_TABLE,
    thingOf(id),
    page,
  );
}

const STATES: readonly Decisions.State[] = [
  "open",
  "approved",
  "feedback",
  "taken_back",
];

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const numOrNull = (v: unknown): number | null | undefined =>
  v === null ? null : typeof v === "number" ? v : undefined;
const strOrNull = (v: unknown): string | null | undefined =>
  v === null ? null : typeof v === "string" ? v : undefined;

/** A version's prior value, narrowed: undefined when it doesn't read as one. */
function restorableFrom(json: string): Restorable | undefined {
  const v: unknown = JSON.parse(json);
  if (!isRecord(v)) return undefined;
  const state = STATES.find((s) => s === v.state);
  const holder = v.holder;
  const decidedAt = numOrNull(v.decidedAt);
  const note = strOrNull(v.note);
  const head = strOrNull(v.head);
  const counts =
    v.counts === null
      ? null
      : typeof v.counts === "boolean"
        ? v.counts
        : undefined;
  const by = v.decidedBy;
  const decidedBy =
    by === null
      ? null
      : isRecord(by) &&
          typeof by.accountId === "number" &&
          (by.ownerId === null || typeof by.ownerId === "number")
        ? { accountId: by.accountId, ownerId: by.ownerId }
        : undefined;
  const chain: Decisions.Hop[] = [];
  if (!Array.isArray(v.chain)) return undefined;
  const hops: readonly unknown[] = v.chain;
  for (const h of hops) {
    if (
      !isRecord(h) ||
      typeof h.from !== "number" ||
      typeof h.to !== "number" ||
      typeof h.at !== "number"
    )
      return undefined;
    const hopNote = strOrNull(h.note);
    if (hopNote === undefined) return undefined;
    chain.push({ from: h.from, to: h.to, note: hopNote, at: h.at });
  }
  if (
    state === undefined ||
    typeof holder !== "number" ||
    decidedAt === undefined ||
    note === undefined ||
    head === undefined ||
    counts === undefined ||
    decidedBy === undefined
  )
    return undefined;
  return { state, holder, chain, decidedBy, decidedAt, note, counts, head };
}

/**
 * POST /decisions/:id/versions/restore: the decision goes back to version `version` (the current
 * one kept first, so a restore is undone the same way). Only the decision: what deciding did (a
 * review, auto-merge) is its own aspect's, with its own history.
 */
function restore(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  id: number,
  version: number,
  now: number,
): Decisions.Read {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const { sql } = context;
    const d = DecisionsSql.select(sql, id);
    if (d === undefined || !mayReadHistory(acting, d))
      return notFound("decision " + String(id) + " not found");
    const kept =
      readVersion(sql, DecisionsSql.VERSIONS_TABLE, thingOf(id), version) ??
      notFound("version " + String(version) + " not found");
    const prior =
      restorableFrom(kept.prior) ??
      fail(500, "internal", "version " + String(version) + " doesn't read");
    keep(access, acting.actor, d, "restore v" + String(version), now);
    DecisionsSql.restore(sql, id, prior, now);
    const after = mustSelect(access, id);
    said(
      access,
      acting,
      after,
      "restored",
      null,
      [{ accountId: after.holder, reason: "state_change" }],
      now,
    );
    return readOf(access, after, acting);
  });
}

/** decisions/sweep: one bounded page of expired versions; the next due time, or null. */
function sweep(access: Repo.ContextAccess, now: number): number | null {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const swept = sweepVersions(context.sql, DecisionsSql.VERSIONS_TABLE, now, {
      page: SWEEP_PAGE,
    });
    const next = swept.more
      ? now
      : DecisionsSql.selectNextSweepDue(context.sql);
    DecisionsSql.setSweepDue(context.sql, next);
    if (next !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "decisions/sweep" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: next },
      );
    StoredSql.addStoredBytes(context.sql, -swept.bytes);
    return next;
  });
}

/** Versions one sweep removes. */
const SWEEP_PAGE = 100;

export type { Restorable };
/**
 * What taking `act` on decision `id` asks of can(), as the thing it does would:
 * - approving a merge turns auto-merge on: pulls:merge, on the pull's base;
 * - approving or giving feedback on a review submits the review: a pull request's write, not an
 *   issue's. Whether it's a verdict, and the base's branch, are judged as it's submitted (a reader's
 *   approval is kept as a comment), so this asks no role a reader lacks;
 * - anything else is the decision's own: issues:write.
 */
function permissionOf(
  access: Repo.ContextAccess,
  id: number,
  act: Decisions.Act,
): { readonly action: Actions.Action; readonly ref?: string } {
  const { sql } = access.context;
  const d = DecisionsSql.select(sql, id);
  if (d?.kind === "merge" && act === "approve") {
    const base = PullsSql.selectRow(sql, d.subject)?.baseRef;
    if (base !== undefined)
      return { action: "pulls:merge", ref: "refs/heads/" + base };
  }
  if (d?.kind === "review" && (act === "approve" || act === "feedback"))
    return { action: "pulls:write" };
  return { action: "issues:write" };
}

/**
 * A timeline's decision events with each decision's chain as it stood at the event: its hops made by
 * then, notes included, read for the whole page in one statement. Any other event is as it was.
 */
function withChains(
  sql: SqlStorage,
  events: readonly Issues.EventVal[],
): Issues.EventVal[] {
  const ids = [
    ...new Set(
      events.flatMap((e) =>
        e.data.event === "decision" ? [e.data.decision] : [],
      ),
    ),
  ];
  const hops = DecisionsSql.hopsOf(sql, ids);
  return events.map((e) =>
    e.data.event === "decision"
      ? {
          ...e,
          chain: (hops.get(e.data.decision) ?? []).filter((h) => h.at <= e.at),
        }
      : e,
  );
}

/** withChains(), over a timeline's items. */
function withChainsOn(
  sql: SqlStorage,
  items: readonly Issues.TimelineItem[],
): Issues.TimelineItem[] {
  const events = withChains(
    sql,
    items.flatMap((i) => (i.kind === "event" ? [i.event] : [])),
  );
  let n = 0;
  return items.map((i) =>
    i.kind === "event" ? { kind: "event", event: events[n++] ?? i.event } : i,
  );
}

export {
  withChains,
  withChainsOn,
  reviews,
  permissionOf,
  deciderOf,
  read,
  list,
  ask,
  act,
  askReview,
  withdraw,
  settleBy,
  changed,
  autoMergeHolds,
  askRunApproval,
  approveRun,
  mayReadHistory,
  versions,
  restorableFrom,
  restore,
  sweep,
};
