// Who may do what on a decision: pure, ported from the gateway's canDecide (auth/can.ts). A
// delegation transfers a decision, never a bypass: whoever finally decides is checked against the
// author rule whatever the chain was, and their own role decides whether a "yes" counts.
import { rank, type Role } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import * as Decisions from "./decisions.ts";

/** The role a kind's "yes" needs to count (and, for merge and run approval, to be given at all). */
const DECISION_ROLE: Readonly<Record<Decisions.Kind, Role | null>> = {
  review: "write",
  merge: "write",
  run_approval: "write",
  ask: null,
};

/**
 * Is `who` the change's author for approval's purposes: the author, an agent the author owns, or
 * an agent whose chain holds the author (its creator, or theirs). An agent's owner is not: a
 * person's review of their agent's work counts.
 */
function isAuthorish(
  who: Pick<Decisions.Decider, "actor" | "chain">,
  author: Repo.AccountId | null,
): boolean {
  if (author === null) return false;
  return (
    who.actor.accountId === author ||
    who.actor.ownerId === author ||
    who.chain.includes(author)
  );
}

function refuse(
  status: 403 | 409 | 422,
  reason: string,
): Decisions.DecideResult {
  return { ok: false, status, reason };
}

/** May `who` take `act` on decision `d`? `to`: the delegate, for delegate. */
function canDecide(
  d: Decisions.Facts,
  who: Decisions.Decider,
  act: Decisions.Act,
  to?: Repo.AccountId,
): Decisions.DecideResult {
  const me = who.actor.accountId;
  if (d.state !== "open")
    return refuse(409, `this decision is already ${d.state.replace("_", " ")}`);
  if (act === "take_back")
    return d.chain.some((h) => h.from === me)
      ? { ok: true, counts: false }
      : refuse(
          403,
          "only someone who delegated this decision can take it back",
        );
  if (me !== d.holder)
    return refuse(403, "this decision is its holder's to make");
  if (act === "delegate") {
    if (to === undefined) return refuse(422, "delegate: name who decides (to)");
    if (to === me) return refuse(422, "delegate: you already decide this");
    if (d.chain.length >= Decisions.MAX_CHAIN)
      return refuse(
        422,
        `delegate: a decision is delegated at most ${String(Decisions.MAX_CHAIN)} times`,
      );
    // The author can never approve, so a hand to them only strands the decision (the same refusal
    // requestReviewers makes; an author's agent may review, and its approval doesn't count).
    if (d.author !== null && to === d.author)
      return refuse(
        422,
        "delegate: the author can't decide on their own change",
      );
    if (to === d.askedOf || d.chain.some((h) => h.from === to || h.to === to))
      return refuse(422, "delegate: they already had this decision");
    return { ok: true, counts: false };
  }
  if (act === "feedback") return { ok: true, counts: false };
  // A review is refused only to the author, as GitHub refuses it: an agent acting for them reviews
  // as itself, and the gate never counts its approval (merge-gate's actingFor). A merge or a run's
  // approval is githost's own, and stays refused to the author's whole side.
  if (
    d.kind === "review" &&
    who.actor.accountId !== d.author &&
    isAuthorish(who, d.author)
  )
    return {
      ok: true,
      counts: false,
      reason:
        "an agent acting for the author: its approval is kept as its own, and doesn't count toward required reviews",
    };
  if (isAuthorish(who, d.author))
    return refuse(
      403,
      d.chain.length > 0
        ? "the author's side can't approve its own change, even when delegated"
        : "the author can't approve its own change",
    );
  const need = DECISION_ROLE[d.kind];
  if (need !== null && rank(who.role) < rank(need)) {
    // Never raised by delegation: a review approval without write is kept but doesn't count.
    if (d.kind === "review")
      return {
        ok: true,
        counts: false,
        reason:
          "the approval doesn't count toward required reviews without write access",
      };
    return refuse(
      403,
      `${d.kind === "merge" ? "merging" : "approving a run"} needs the ${need} role (you have ${who.role ?? "none"})`,
    );
  }
  return { ok: true, counts: true };
}

/** A decision's facts, as the rules read them. */
function factsOf(d: Decisions.Val): Decisions.Facts {
  return {
    kind: d.kind,
    state: d.state,
    askedOf: d.askedOf,
    holder: d.holder,
    chain: d.chain.map((h) => ({ from: h.from, to: h.to })),
    author: d.author?.accountId ?? null,
  };
}

/** Delegates offered: at most this many. */
const SUGGESTED = 5;

/**
 * What `who` may do on `d`: approve (and whether it counts), feedback, delegate (to whom it's
 * suggested, from `candidates`: nobody already in it, nor `who`), take back.
 */
function viewerOf(
  d: Decisions.Val,
  who: Decisions.Decider,
  candidates: readonly Repo.AccountId[],
): Decisions.Viewer {
  const f = factsOf(d);
  const me = who.actor.accountId;
  const approve = canDecide(f, who, "approve");
  const feedback = canDecide(f, who, "feedback");
  // Any account not in the chain stands in for the delegate: may `who` hand it on at all?
  const delegate = canDecide(f, who, "delegate", -1);
  const takeBack = canDecide(f, who, "take_back");
  const had = new Set([f.askedOf, ...f.chain.flatMap((h) => [h.from, h.to])]);
  const suggested = [...new Set([d.askedBy.accountId, ...candidates])]
    .filter((id) => id !== me && !had.has(id))
    .slice(0, SUGGESTED);
  return {
    approve: approve.ok
      ? {
          allowed: true,
          counts: approve.counts,
          ...(approve.reason === undefined ? {} : { reason: approve.reason }),
        }
      : { allowed: false, reason: approve.reason },
    feedback: feedback.ok
      ? { allowed: true }
      : { allowed: false, reason: feedback.reason },
    delegate: delegate.ok
      ? {
          allowed: true,
          suggested,
          asker:
            had.has(d.askedBy.accountId) || d.askedBy.accountId === me
              ? null
              : d.askedBy.accountId,
        }
      : { allowed: false, reason: delegate.reason },
    takeBack: { allowed: takeBack.ok },
  };
}

export { DECISION_ROLE, isAuthorish, canDecide, factsOf, viewerOf };
