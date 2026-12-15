// What a Repo event means to the payer's Tenant (program event-path.md, piece A): Repo's own event,
// translated in the transaction that records it, into the Tenant's shapes (tenant/ingest/ingest.ts).
// It reads only this repository's rows (the repository, an issue or pull request), never a call.
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Events from "../events/events.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Reviews from "../tenant/reviews/reviews.ts";
import { MAX_FEED_PAYLOAD, type Outgoing } from "./replication.ts";
import type { SqlStorage } from "@cloudflare/workers-types";

/** The repository's own facts as the Tenant's directory keeps them. */
function created(repo: Repo.Val): Outgoing {
  return {
    type: "repo/created",
    repoId: repo.repoId,
    name: repo.name,
    ownerId: repo.ownerId,
    visibility: repo.visibility,
    createdAt: repo.createdAt,
  };
}

/** The repository's facts beyond its name: what a listing shows, and its `updated` and `pushed` orders. */
function facts(repo: Repo.Val): Outgoing {
  return {
    type: "repo/facts",
    repoId: repo.repoId,
    description: repo.description,
    defaultBranch: repo.defaultBranch,
    parentId: repo.parentId,
    updatedAt: repo.updatedAt,
    pushedAt: repo.pushedAt,
  };
}

/** A pull request's own state as a review list shows it, as it stands now. */
function pullOf(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Reviews.Pull | null {
  const p = PullsSql.select(sql, repoId, number);
  if (p === undefined) return null;
  return {
    baseRef: p.base.ref,
    draft: p.draft,
    reviewState: p.reviewState,
    mergeable: p.mergeable,
    waitingOn: { kind: p.waitingOn.kind, accounts: p.waitingOn.accounts },
    additions: p.additions,
    deletions: p.deletions,
    changedFiles: p.changedFiles,
  };
}

/** An issue or pull request as the Tenant's review index keeps it; removed once it's gone. */
function review(sql: SqlStorage, repoId: number, number: number): Outgoing {
  const row = IssuesSql.selectRow(sql, number);
  if (row === undefined) return { type: "review/removed", repoId, number };
  const entry: Reviews.Entry = {
    repoId,
    number,
    kind: row.isPull !== 0 ? "pull" : "issue",
    state:
      row.mergedAt !== null
        ? "merged"
        : row.state === "open"
          ? "open"
          : "closed",
    title: row.title,
    authorId: row.authorId,
    involved: IssuesSql.selectAssignees(sql, number),
    updatedAt: row.updatedAt,
    comments: row.comments,
    pull: row.isPull !== 0 ? pullOf(sql, repoId, number) : null,
  };
  return { type: "review/upsert", entry };
}

/** A feed payload, without its fields when they'd outgrow a feed row. */
function feedPayload(
  payload: Events.Def["payload"],
): Readonly<Record<string, unknown>> {
  return JSON.stringify(payload).length > MAX_FEED_PAYLOAD
    ? { truncated: true }
    : payload;
}

/**
 * The Tenant events `event` stands for, against `repo` as it is after the change. A transfer isn't
 * here: it changes the destination, which replication-ops.ts handles.
 */
function translate(
  sql: SqlStorage,
  repo: Repo.Val,
  event: Events.Def,
): Outgoing[] {
  const repoId = repo.repoId;
  switch (event.type) {
    case "repo.created":
      return [created(repo), facts(repo)];
    case "repo.edited": {
      const out: Outgoing[] = [];
      if (
        event.payload.renamedFrom !== null &&
        event.payload.renamedFrom !== undefined
      )
        out.push({ type: "repo/renamed", repoId, name: repo.name });
      if (
        event.payload.visibilityFrom !== null &&
        event.payload.visibilityFrom !== undefined
      )
        out.push({
          type: "repo/visibility",
          repoId,
          visibility: repo.visibility,
        });
      out.push(facts(repo));
      return out;
    }
    // Deleted: out of the listing for the window; restored: listed again as itself (its createdAt,
    // its state now); purged: gone, with everything the window kept.
    case "repo.deleted":
      return [{ type: "repo/deleted", repoId }];
    case "repo.restored":
      return [created(repo), facts(repo)];
    case "repo.purged":
      return [{ type: "repo/removed", repoId }];
    case "repo.transferred":
      return [];
    default:
      break;
  }
  const number = Number(event.subject.id);
  const about =
    (event.subject.kind === "issue" || event.subject.kind === "pull") &&
    Number.isSafeInteger(number) &&
    number > 0;
  const feed: Outgoing = {
    type: "feed/event",
    repoId,
    actorId: event.actor?.accountId ?? null,
    kind: event.type,
    payload: feedPayload(event.payload),
    involved: event.mentions ?? [],
    subject: { kind: event.subject.kind, id: event.subject.id },
    // The title as it stands at the event, so every row names what it's about.
    title: about ? (IssuesSql.selectRow(sql, number)?.title ?? null) : null,
  };
  if (about) return [feed, review(sql, repoId, number)];
  // A push moves pushedAt, which the Tenant's `pushed` order reads.
  return event.type === "refs.pushed" ? [feed, facts(repo)] : [feed];
}

export { created, facts, translate };
