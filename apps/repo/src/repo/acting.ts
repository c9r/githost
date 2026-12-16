// Acting: who is doing a collab write and what they may do, built in one place from can()'s answer.
// The issues and pulls ops decide their per-field rules from it inside one transaction (issues-ops.ts
// says why they don't call can() themselves), so their trust in Acting is trust in can(): no route
// assembles a role by hand.
import { HttpError } from "@githost/lib/http-error";
import type * as Issues from "../issues/issues.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Refs from "../refs/refs.ts";
import type * as Events from "../events/events.ts";
import { rank } from "./actions.ts";
import type { Answer as CanAnswer } from "./can.ts";
import type * as Repo from "./repo.ts";

/**
 * The Acting of someone whose act was judged when they made it and is only written down now: a push's
 * effects, a merge that landed, an import's history. Nothing here asks whether they may act: for a new
 * act in someone's name, ask can(), canStill() or canNow(), and use actingOf.
 */
const recorded = (facts: Issues.ActingFacts): Issues.Acting => ({
  ...facts,
  [judged]: true,
});

/**
 * GitHub's author_association, from what this repository knows: its owner; a collaborator (any role
 * above read, or read on a private repository); a contributor (an author of a merged pull request
 * here); first-time (an author of a pull request here, none merged); none. Organization membership
 * isn't in can()'s answer, so an org member reads as a collaborator until the Tenant's role says it.
 */
function relationOf(
  access: Repo.ContextAccess,
  answer: CanAnswer,
): Issues.AuthorRelation {
  const { entity, sql } = access.context;
  const id = answer.subject.accountId;
  if (id === null) return "none";
  if (id === entity.ownerId) return "owner";
  if (answer.role !== "read" || entity.visibility !== "public")
    return "collaborator";
  const history = IssuesSql.selectAuthorHistory(sql, id);
  if (history.mergedPulls > 0) return "contributor";
  if (history.pulls > 0) return "first-time";
  return "none";
}

/** The Acting for a caller can() answered; refuses no one (can() already did). */
function actingOf(
  access: Repo.ContextAccess,
  answer: CanAnswer,
): Issues.Acting {
  const id = answer.subject.accountId;
  // A caller with no account (a job's claim) may be let through can(), but writes are someone's:
  // refused as main's needUser refused it, never a 500. A good credential that only reads here as a
  // visitor is 403, so its client isn't sent for another.
  if (answer.visitor === true)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "this credential reads this repository only as a visitor",
    });
  if (id === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "authentication required",
    });
  return {
    [judged]: true,
    actor: { accountId: id, ownerId: answer.subject.ownerId },
    act: answer.act,
    role: answer.role,
    relation: relationOf(access, answer),
    chain: answer.subject.chain,
    pushes: answer.pushes,
    countsAs: answer.countsAs,
    refs: answer.refs,
  };
}

/** The reader a page shows its allowances to: null for an anonymous caller (or a job). */
function readerOf(
  access: Repo.ContextAccess,
  answer: CanAnswer,
): Issues.Acting | null {
  return answer.subject.accountId === null ? null : actingOf(access, answer);
}

/**
 * The Acting for a ref write's author: who a push moved a pull's head as. can() let them write the
 * ref, so they're the owner or a collaborator. Null for a write by githost itself.
 */
function pusherOf(
  access: Repo.ContextAccess,
  write: Pick<Refs.Write, "act">,
): Issues.Acting | null {
  const actor = Acts.actorOf(write.act);
  if (actor === null) return null;
  return {
    [judged]: true,
    actor,
    act: write.act,
    role: write.act.role,
    relation:
      actor.accountId === access.context.entity.ownerId
        ? "owner"
        : "collaborator",
    chain: write.chain,
    countsAs: write.countsAs,
    refs: null,
    ...(write.hook === undefined ? {} : { mod: true }),
  };
}

/** Whose act it is, for the hooks that may hear it (events.ts Standing). */
function standingOf(
  by: Pick<Issues.Acting, "role" | "mod"> | null,
): Events.Standing {
  if (by?.mod === true) return "mod";
  return rank(by?.role) >= rank("write") ? "writer" : "stranger";
}

