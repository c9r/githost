// Acting: who is doing a collab write and what they may do, built in one place from can()'s answer.
// The issues and pulls ops decide their per-field rules from it inside one transaction (issues-ops.ts
// says why they don't call can() themselves), so their trust in Acting is trust in can(): the type
// itself can be made here alone, from an answer (actingOf), or for an act githost records that was
// judged when it was made (recorded).
import { JOB_ID } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Acts from "../acts/acts.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { type Answer as CanAnswer, decidingClaims } from "./can.ts";
import { judged } from "./judged.ts";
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
  // A CI job's token has no account to do this as: refused in GitHub's words for it, 403, so its
  // client isn't sent for another credential. So is one that only reads here as a visitor.
  if (answer.subject.kind === "job")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Resource not accessible by integration: a workflow's GITHUB_TOKEN can't do this",
    });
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
    paths: answer.paths,
    ...(fullCredential(access) ? { full: true as const } : {}),
  };
}

/**
 * Whether the caller presented a credential that could start an agent by hand, as auth judges one
 * (requireFullCredential): a person or an agent with no token limits, never a connector. A
 * fine-grained token is never full, however wide its limits.
 */
function fullCredential(access: Pick<Repo.ContextAccess, "claims">): boolean {
  const c = decidingClaims(access.claims);
  return (
    (c?.kind === "user" || c?.kind === "agent") &&
    c.token === null &&
    c.credential.kind !== "connector"
  );
}

/**
 * Who a row says did something: the account can() answered, or, for a CI job's token, the author that
 * is no account (JOB_ID). 401 for no one.
 */
function authorOf(answer: CanAnswer): Repo.Actor {
  const { accountId, ownerId, kind } = answer.subject;
  if (accountId !== null) return { accountId, ownerId };
  if (kind === "job") return { accountId: JOB_ID, ownerId: null };
  throw new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "authentication required",
  });
}

/**
 * actingOf for a route a CI job's token may write too, within its `permissions`: opening, editing
 * and labeling issues and pull requests, comments, checks and statuses. A route opts in by calling
 * this; every other refuses a job (actingOf), so a job approves nothing, decides nothing, reacts to
 * nothing and watches nothing. A job acts as JOB_ID: its comments are any job's of this
 * repository to edit, as GitHub's are.
 */
function actingWithJob(
  access: Repo.ContextAccess,
  answer: CanAnswer,
): Issues.Acting {
  if (answer.subject.kind !== "job") return actingOf(access, answer);
  return {
    [judged]: true,
    actor: authorOf(answer),
    act: answer.act,
    role: answer.role,
    relation: "none",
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
  };
}

export {
  recorded,
  actingOf,
  actingWithJob,
  authorOf,
  pusherOf,
  readerOf,
  relationOf,
};
