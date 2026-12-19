// What a Repo event means to the payer's Tenant (program event-path.md, piece A): Repo's own event,
// translated in the transaction that records it, into the Tenant's shapes (tenant/ingest/ingest.ts).
// It reads only this repository's rows (the repository, an issue or pull request), never a call.
import { closesHere } from "../issues/closing-refs.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as PullsChecks from "../pulls/pulls-checks.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RecordSql from "../record/record-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { ZERO_OID } from "../refs/refs.ts";
import type * as Events from "../events/events.ts";
import * as Words from "../events/words.ts";
import type * as Repo from "../repo/repo.ts";
import { SEARCH_TEXT } from "../tenant/ingest/ingest.ts";
import { MAX_VERDICTS } from "../tenant/reviews/reviews.ts";
import type * as Landed from "../tenant/landed/landed.ts";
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

/**
 * The repository's facts beyond its name: what a listing shows, and its `updated` and `pushed`
 * orders. Its refs and open pulls come from rows their aspects' triggers keep: two reads, never a count.
 */
function facts(sql: SqlStorage, repo: Repo.Val): Outgoing {
  const refs = RefsSql.selectFacts(sql);
  return {
    type: "repo/facts",
    repoId: repo.repoId,
    description: repo.description,
    defaultBranch: repo.defaultBranch,
    parentId: repo.parentId,
    updatedAt: repo.updatedAt,
    pushedAt: repo.pushedAt,
    lastPush:
      refs.lastPushRef === null
        ? null
        : { accountId: refs.lastPushAgent, ref: refs.lastPushRef },
    refs: refs.refs,
    openPulls: IssuesSql.countOpenPulls(sql),
    archived: repo.settings.archived,
    publicStatuses: repo.settings.publicStatuses,
  };
}

/**
 * The pull events that change how many pulls a repository's row counts open. A ref write sends the
 * facts itself (ReplicationOps.recordFacts, from RefsOps.apply), whoever writes.
 */
const OPEN_PULL_EVENTS: ReadonlySet<Events.Def["type"]> = new Set([
  "pulls.opened",
  "pulls.closed",
  "pulls.reopened",
  "pulls.merged",
]);

/**
 * Whether a push to `ref` goes to the feed: a branch or a tag. Migrations feed/0006 and views/0012
 * took the rest out of the rows from before, in the same terms.
 */
function feedRef(ref: unknown): boolean {
  return (
    typeof ref === "string" &&
    (ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/"))
  );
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
    ...verdictsOf(sql, number),
    ...failingOf(sql, p.base.ref, p.head.oid),
  };
}

/** The head's failing required checks and where each says to look, and all its checks rolled up. */
function failingOf(
  sql: SqlStorage,
  baseRef: string,
  headOid: string,
): Pick<Reviews.Pull, "failingRequired" | "failingUrls" | "checks"> {
  const failingRequired = PullsChecks.failingRequired(sql, {
    baseRef,
    headOid,
  });
  return {
    failingRequired,
    failingUrls: PullsChecks.failingRequiredUrls(sql, headOid, failingRequired),
    checks: PullsChecks.rolledUp(sql, headOid),
  };
}

/**
 * A pull's revision and the verdicts that changed most recently, as the Tenant's entry carries
 * them: the Tenant keeps each by reviewer, so one that changed earlier is already there.
 */
function verdictsOf(
  sql: SqlStorage,
  number: number,
): Pick<Reviews.Pull, "revision" | "verdicts"> {
  const rows = PullsSql.selectLatestVerdicts(sql, number, MAX_VERDICTS);
  return {
    revision: PullsSql.selectRevision(sql, number),
    verdicts: rows.map((r) => ({
      accountId: r.authorId,
      state:
        r.state === "APPROVED"
          ? "approved"
          : r.state === "CHANGES_REQUESTED"
            ? "changes_requested"
            : "dismissed",
      revision: r.revision,
    })),
  };
}

/** Comments one item's search text reads at most; the text stops sooner at SEARCH_TEXT characters. */
const SEARCH_COMMENTS = 100;

/**
 * What the Tenant's search finds words in: the body, then the comments oldest first, to
 * SEARCH_TEXT characters (never half a surrogate pair).
 */
function searchText(sql: SqlStorage, number: number, body: string): string {
  let text = body;
  for (const c of IssuesSql.selectCommentBodies(sql, number, SEARCH_COMMENTS)) {
    if (text.length >= SEARCH_TEXT) break;
    text += "\n" + c;
  }
  if (text.length <= SEARCH_TEXT) return text;
  const cut = text.slice(0, SEARCH_TEXT);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** A pull's merge queue entry as the Tenant keeps it: its base and seq place it, at read. */
function queueOf(sql: SqlStorage, number: number): Reviews.Queue | null {
  const e = MergeQueueSql.selectEntry(sql, number);
  if (e === undefined) return null;
  return {
    base: e.base,
    seq: e.seq,
    state:
      e.state === "queued" || e.state === "failed"
        ? e.state
        : e.state === "locked"
          ? "landing"
          : "building",
    enqueuedAt: e.enqueuedAt,
  };
}

/** What an event adds to no one: a queue step's, or any change the Repo sends outside an event. */
const NONE_ADDED: Reviews.PeopleAdded = { mentioned: [], commenter: null };

/** An issue or pull request as the Tenant's review index keeps it; removed once it's gone. */
function review(
  sql: SqlStorage,
  repoId: number,
  number: number,
  added: Reviews.PeopleAdded,
): Outgoing {
  const row = IssuesSql.selectRow(sql, number);
  if (row === undefined) return { type: "review/removed", repoId, number };
  const assignees = IssuesSql.selectAssignees(sql, number);
  // An account asked to review; a team's request names no one account.
  const requested =
    row.isPull !== 0 ? PullsSql.selectReviewers(sql, number).accounts : [];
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
    involved: [...new Set([...assignees, ...requested])],
    assignees,
    requested,
    labelIds: IssuesSql.selectIssueLabels(sql, repoId, number).map(
      (l) => l.labelId,
    ),
    parent: row.parent,
    typeId: row.typeId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: row.closedAt,
    mergedAt: row.mergedAt,
    comments: row.comments,
    pull: row.isPull !== 0 ? pullOf(sql, repoId, number) : null,
    queue: row.isPull !== 0 ? queueOf(sql, number) : null,
  };
  return {
    type: "review/upsert",
    entry,
    added,
    text: searchText(sql, number, row.body),
  };
}

/**
 * A label as it stands after its event (created, edited, deleted or restored): one event for the
 * label, never one per issue carrying it. Nothing when the row is gone.
 */
function label(sql: SqlStorage, repoId: number, labelId: number): Outgoing[] {
  const row = IssuesSql.selectLabelRow(sql, labelId);
  return row === undefined
    ? []
    : [
        {
          type: "repo/label",
          repoId,
          label: {
            labelId,
            name: row.name,
            color: row.color,
            deleted: row.deletedAt !== null,
          },
        },
      ];
}

/**
 * A feed payload, without its fields when they'd outgrow a feed row. `tell` and `own` are for notify,
 * which reads them from the event itself: whom it tells, and what each hears.
 */
function feedPayload(
  event: Events.Def["payload"],
): Readonly<Record<string, unknown>> {
  const payload = Object.fromEntries(
    Object.entries(event).filter(([k]) => k !== "tell" && k !== "own"),
  );
  return JSON.stringify(payload).length > MAX_FEED_PAYLOAD
    ? { truncated: true }
    : payload;
}

/**
 * What `event` landed on the default branch, and what it was for: a pull request merged into it, for
 * the issue its description closes here, else for itself; or a push straight to it. Null for
 * anything else, a merge's own move of the branch among them (its `reason` isn't a push's).
 */
function landedFor(
  sql: SqlStorage,
  repo: Repo.Val,
  event: Events.Def,
): Landed.Outcome | null {
  const main = "refs/heads/" + repo.defaultBranch;
  const { payload } = event;
  if (event.type === "refs.pushed")
    return payload["ref"] === main &&
      payload["reason"] === "push" &&
      payload["old"] !== ZERO_OID &&
      payload["new"] !== ZERO_OID
      ? { kind: "push", number: 0, pull: null }
      : null;
  if (event.type !== "pulls.merged" || payload["baseRef"] !== main) return null;
  const pull = Number(event.subject.id);
  const row = IssuesSql.selectRow(sql, pull);
  const closes = row === undefined ? null : closesHere(pull, row.body);
  // An issue the Tenant lists: not a pull request's number, and not an issue file, which it has no
  // entry of to name.
  const issue = closes === null ? undefined : IssuesSql.selectRow(sql, closes);
  return issue !== undefined && issue.isPull === 0
    ? { kind: "issue", number: issue.number, pull }
    : { kind: "pull", number: pull, pull };
}

/**
 * The Tenant events `event` stands for, against `repo` as it is when the fan-out reads it. A
 * transfer's new payer gets the repository whole; the old one's removal is put when it's recorded.
 */
function translate(
  sql: SqlStorage,
  repo: Repo.Val,
  event: Events.Def,
): Outgoing[] {
  const repoId = repo.repoId;
  switch (event.type) {
    case "repo.created":
      return [created(repo), facts(sql, repo)];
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
      out.push(facts(sql, repo));
      return out;
    }
    // Deleted: out of the listing for the window; restored: listed again as itself (its createdAt,
    // its state now); purged: gone, with everything the window kept.
    case "repo.deleted":
      return [{ type: "repo/deleted", repoId }];
    case "repo.restored":
      return [created(repo), facts(sql, repo)];
    // Its removal is put when it's recorded, with the cause then (replication-ops.ts recorded).
    case "repo.purged":
      return [];
    case "repo.transferred":
      return [created(repo), facts(sql, repo)];
    case "refs.pushed":
      // The feed is what people read: a move of a branch or a tag. Any other ref is githost's
      // machinery or a tool's (the landing queue and lock, refs/locks/*), and none goes to a feed,
      // here or in an agent's copy. The repository still records it: its ref log, CI, webhooks and
      // hooks read their own events, never the feed.
      if (!feedRef(event.payload["ref"])) return [];
      break;
    default:
      break;
  }
  // An issue or pull request, or a comment on one (its payload names which): the entry it changes
  // goes with the row, so the Tenant's count, order and search text follow every comment.
  const onIssue = Reflect.get(event.payload, "issue");
  const number =
    event.subject.kind === "issue-comment"
      ? typeof onIssue === "number"
        ? onIssue
        : 0
      : Number(event.subject.id);
  const about =
    (event.subject.kind === "issue" ||
      event.subject.kind === "pull" ||
      event.subject.kind === "issue-comment") &&
    Number.isSafeInteger(number) &&
    number > 0;
  // A comment's or review's opening words go on the one row that posted it; an edit, a delete or a
  // restore sends that row its words as they stand now, ahead of its own.
  const wrote = Words.wrote(event);
  const words = wrote === null ? undefined : Words.written(sql, event);
  // An issue that's a file: its title is its file's, and the Tenant keeps no entry of it.
  const file = about ? IssuesSql.selectFilePath(sql, number) : undefined;
  const titled =
    file === undefined
      ? IssuesSql.selectRow(sql, number)
      : RecordSql.selectFileRow(sql, "record_files", file);
  const feed: Outgoing = {
    type: "feed/event",
    repoId,
    actorId: event.actor?.accountId ?? null,
    // An agent's home is its owner's Tenant: its activity is copied there.
    actorHome: event.actor?.ownerId ?? null,
    kind: event.type,
    payload: feedPayload(
      wrote === "posted" && words !== undefined
        ? { ...event.payload, excerpt: { ...words.excerpt } }
        : event.payload,
    ),
    involved: event.mentions ?? [],
    subject: { kind: event.subject.kind, id: event.subject.id },
    // The title as it stands at the event, so every row names what it's about.
    title: about ? (titled?.title ?? null) : null,
  };
  // What this event adds to the entry's people: its mentions, and a new comment's author.
  const added: Reviews.PeopleAdded = {
    mentioned: event.mentions ?? [],
    commenter:
      event.type === "issues.comment_created"
        ? (event.actor?.accountId ?? null)
        : null,
  };
  const labelId = Number(event.subject.id);
  const out: Outgoing[] = about
    ? file === undefined
      ? [feed, review(sql, repoId, number, added)]
      : [feed]
    : event.subject.kind === "label" &&
        Number.isSafeInteger(labelId) &&
        labelId > 0
      ? [feed, ...label(sql, repoId, labelId)]
      : [feed];
  if (OPEN_PULL_EVENTS.has(event.type)) out.push(facts(sql, repo));
  const outcome = landedFor(sql, repo, event);
  if (outcome !== null) out.push({ type: "repo/landed", repoId, outcome });
  if (wrote === "changed" && words !== undefined)
    out.unshift({
      type: "feed/reworded",
      repoId,
      subject: { kind: event.subject.kind, id: event.subject.id },
      authorId: words.author.accountId,
      authorHome: words.author.ownerId,
      excerpt: words.excerpt,
    });
  return out;
}

export { NONE_ADDED, created, facts, feedRef, review, translate };
