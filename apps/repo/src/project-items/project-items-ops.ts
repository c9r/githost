// Project items, the Repo's side (ISSUES-DB.md): each Project an issue or pull request here is an
// item of keeps a copy of its facts, and the Repo tells it when they change.
//
// - A Project joins when it adds the item: the one call that reads the issue for it records the
//   membership too (POST /project-items/:n), and leaves when it deletes the item.
// - A change to the issue (each event recordEvent records that changes what an item copies) marks
//   each of its Projects waiting and queues one project-items/facts message for each one not
//   already waiting. Nothing leaves the write.
// - Each message is one call: the issue as it is when the message runs, to its Project's PUT
//   /items/facts. The drain runs as many as the alarm's budget covers (routes.ts ALARM_BUDGETS) and
//   leaves the rest for the next alarm, so no invocation's subrequests grow with the number of
//   Projects. A burst of changes is one message per Project, since a waiting one reads them all.
// - A Project that answers 404 (deleted, or the item gone) ends the membership here; otherwise it
//   answers its item's id and Status, which the membership keeps.
//
// How stale an item's copy can be: one queue hop, normally under a second after the write; while a
// Project is unreachable, as long as the queue's retries (Queue.QUEUE_RETRY, about two minutes).
// What changes elsewhere and not on the issue (a label's color, a milestone's title, a person's
// login) reaches an item at the issue's next change; a parent's new title is sent to its
// sub-issues' Projects at once, since the Parent issue column and its groups show it.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Events from "../events/events.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Issues from "../issues/issues.ts";
import * as Projects from "../projects/projects.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordNumbers from "../record/record-numbers.ts";
import * as ProjectItemsSql from "./project-items-sql.ts";

/** Tell `projectId` that issue `number` changed. */
interface ProjectItemsFactsMessage {
  readonly type: "project-items/facts";
  readonly number: number;
  readonly projectId: number;
}

/** Offer issue `number` to `projectId`, which adds from here by itself (GitHub's auto-add). */
interface ProjectItemsOfferMessage {
  readonly type: "project-items/offer";
  readonly number: number;
  readonly projectId: number;
}

type ProjectItemsMessage = ProjectItemsFactsMessage | ProjectItemsOfferMessage;

/** The most Projects that add from one repository by themselves: the offers one event can queue. */
const MAX_AUTO_ADD_PROJECTS = 20;

/** The events that change what an item copies (projects.ts ContentFacts). */
const CHANGES_FACTS: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "issues.edited",
  "issues.closed",
  "issues.reopened",
  "issues.labeled",
  "issues.unlabeled",
  "issues.assigned",
  "issues.unassigned",
  "issues.milestoned",
  "issues.demilestoned",
  "issues.typed",
  "issues.untyped",
  "issues.sub_issue_added",
  "issues.sub_issue_removed",
  "issues.parent_issue_added",
  "issues.parent_issue_removed",
  "issues.blocked_by_added",
  "issues.blocked_by_removed",
  "issues.restored",
  "pulls.edited",
  "pulls.renamed",
  "pulls.closed",
  "pulls.reopened",
  "pulls.labeled",
  "pulls.unlabeled",
  "pulls.assigned",
  "pulls.unassigned",
  "pulls.milestoned",
  "pulls.demilestoned",
  "pulls.restored",
  "pulls.merged",
  // A card marks a draft (ContentExtras).
  "pulls.ready_for_review",
  "pulls.converted_to_draft",
  // An issue's linked pull requests, and a pull's reviewers.
  "issues.cross_referenced",
  "pulls.review_requested",
  "pulls.review_request_removed",
  "pulls.review_submitted",
  "pulls.review_dismissed",
  "pulls.review_restored",
]);

/** What an issue's item says of a pull request that names it (projects.ts LinkedPull). */
const CHANGES_LINKED: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "pulls.edited",
  "pulls.renamed",
  "pulls.closed",
  "pulls.reopened",
  "pulls.merged",
  "pulls.ready_for_review",
  "pulls.converted_to_draft",
]);

/** What opens one: offered to the Projects adding from here, as a change is. */
const OPENS: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "issues.opened",
  "pulls.opened",
]);

/**
 * An issue closing or reopening changes its parent's summary (subIssues.completed) and whether each
 * issue it blocks is blocked (at most Issues.MAX_DEPENDENCIES) too.
 */
const CHANGES_OTHERS: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "issues.closed",
  "issues.reopened",
]);

function queueFacts(sql: SqlStorage, number: number, now: number): void {
  for (const projectId of ProjectItemsSql.markChanged(sql, number))
    QueueSql.enqueue(
      sql,
      {
        type: "project-items/facts",
        number,
        projectId,
      } satisfies ProjectItemsFactsMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

function queueOffers(sql: SqlStorage, number: number, now: number): void {
  for (const projectId of ProjectItemsSql.markOffered(sql, number))
    QueueSql.enqueue(
      sql,
      {
        type: "project-items/offer",
        number,
        projectId,
      } satisfies ProjectItemsOfferMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

/** The issue or pull request an event is about; a submitted review's is the pull it's on. */
function numberOf(event: Events.Def): number | undefined {
  const { subject } = event;
  const n =
    subject.kind === "issue" || subject.kind === "pull"
      ? Number(subject.id)
      : subject.kind === "review"
        ? event.payload["pull"]
        : undefined;
  return typeof n === "number" && Number.isSafeInteger(n) ? n : undefined;
}

/**
 * recordEvent's hook, in the write's transaction: an event on an issue or pull request that changes
 * its facts queues a message for each of its Projects not already waiting, and one that opens or
 * changes is offered to each Project adding from here that hasn't it. Local and synchronous.
 */
function recorded(
  sql: SqlStorage,
  repoId: number,
  event: Events.Def,
  now: number,
): void {
  const opens = OPENS.has(event.type);
  if (!opens && !CHANGES_FACTS.has(event.type)) return;
  const number = numberOf(event);
  if (number === undefined) return;
  queueOffers(sql, number, now);
  if (opens) return;
  queueFacts(sql, number, now);
  // A new title is its sub-issues' parent title too (extrasOf): at most Issues.MAX_SUB_ISSUES.
  if (event.type === "issues.edited" && retitled(event))
    for (const child of IssuesSql.selectSubKeys(sql, number))
      if (child.repoId === null) queueFacts(sql, child.number, now);
  if (CHANGES_LINKED.has(event.type))
    for (const issue of ProjectItemsSql.issuesNamedBy(sql, repoId, number))
      queueFacts(sql, issue, now);
  if (CHANGES_OTHERS.has(event.type)) {
    const parent = IssuesSql.selectRow(sql, number)?.parent ?? null;
    if (parent !== null) queueFacts(sql, parent, now);
    for (const blocked of IssuesSql.selectBlockedNumbers(sql, number))
      queueFacts(sql, blocked, now);
  }
}

/** Whether an edit changed the title (its payload's `changes.title`). */
function retitled(event: Events.Def): boolean {
  const changes = event.payload["changes"];
  return (
    typeof changes === "object" &&
    changes !== null &&
    !Array.isArray(changes) &&
    "title" in changes
  );
}

/**
 * project-items/facts: the issue as it is now, to its Project, one call. A membership already gone
 * (the item deleted since) or an issue gone sends nothing; a Project that answers "gone" ends it.
 */
async function factsStep(
  context: Repo.Context,
  message: ProjectItemsFactsMessage,
): Promise<void> {
  const { sql, entity } = context;
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const issue = context.storage.transactionSync(() =>
    ProjectItemsSql.take(sql, message.number, message.projectId) &&
    IssuesSql.selectRow(sql, message.number) !== undefined
      ? IssuesOps.mustIssue(access, message.number)
      : undefined,
  );
  if (issue === undefined) return;
  const told = await context.ports.projectFacts.tell(message.projectId, {
    repoId: entity.repoId,
    repo: entity.name,
    issue,
    extras: extrasOf(sql, entity.repoId, issue),
  });
  context.storage.transactionSync(() => {
    if (told === "gone")
      ProjectItemsSql.leave(sql, message.number, message.projectId);
    // The Project's item for it, as the Project says: two adds at once may have left the other's.
    else
      ProjectItemsSql.rejoin(sql, message.number, {
        projectId: message.projectId,
        itemId: told.itemId,
        status: told.status,
      });
  });
}

/**
 * project-items/offer: the issue as it is now, to a Project that adds from here, one call. Its
 * filter decides; added, the membership is recorded from its answer. An issue file, one already its
 * item or one gone sends nothing; "gone" (the Project is no more) ends the listening.
 */
async function offerStep(
  context: Repo.Context,
  message: ProjectItemsOfferMessage,
): Promise<void> {
  const { sql, entity } = context;
  const { number, projectId } = message;
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const issue = context.storage.transactionSync(() =>
    ProjectItemsSql.takeOffer(sql, number, projectId) &&
    IssuesSql.selectRow(sql, number) !== undefined &&
    RecordNumbers.fileAt(sql, number) === undefined
      ? IssuesOps.mustIssue(access, number)
      : undefined,
  );
  if (issue === undefined) return;
  const answer = await context.ports.projectFacts.offer(projectId, {
    repoId: entity.repoId,
    repo: entity.name,
    issue,
    extras: extrasOf(sql, entity.repoId, issue),
  });
  context.storage.transactionSync(() => {
    if (answer === "gone") ProjectItemsSql.setAutoAdd(sql, projectId, false);
    else if (answer.itemId !== null) {
      const m = { projectId, itemId: answer.itemId, status: answer.status };
      ProjectItemsSql.join(sql, number, m, Date.now());
      ProjectItemsSql.rejoin(sql, number, m);
    }
  });
}

/**
 * What an item keeps beside its issue, read here: its parent's title, an issue's linked pull requests,
 * and a pull's draft flag and reviewers.
 */
function extrasOf(
  sql: Repo.Context["sql"],
  repoId: number,
  issue: Issues.Val,
): Projects.ContentExtras {
  return {
    parentTitle:
      issue.parent === null
        ? null
        : (IssuesSql.selectRow(sql, issue.parent)?.title ?? null),
    draft: issue.isPull && PullsSql.selectDraft(sql, issue.number) === true,
    linkedPulls: issue.isPull
      ? []
      : ProjectItemsSql.linkedPulls(
          sql,
          repoId,
          issue.number,
          Projects.MAX_ITEM_LINKED,
        ),
    reviewers: issue.isPull ? reviewersOf(sql, issue.number) : [],
  };
}

/**
 * A pull's reviewers: each person's latest approval or change request, then those asked who haven't
 * answered. Someone asked again after answering is asked. Teams asked aren't named here: a team's
 * name is its organization's to show, and an item's readers may be outside it.
 */
function reviewersOf(
  sql: Repo.Context["sql"],
  number: number,
): Projects.ContentExtras["reviewers"] {
  const asked = PullsSql.selectReviewers(sql, number).accounts;
  const given = PullsSql.selectLatestVerdicts(
    sql,
    number,
    Projects.MAX_ITEM_REVIEWERS,
  ).flatMap((v): Projects.ContentExtras["reviewers"][number][] =>
    asked.includes(v.authorId)
      ? []
      : v.state === "APPROVED"
        ? [{ accountId: v.authorId, word: "approved" }]
        : v.state === "CHANGES_REQUESTED"
          ? [{ accountId: v.authorId, word: "changes_requested" }]
          : [],
  );
  // Who only commented, with no verdict and not asked again: GitHub's field counts them too.
  const named = new Set([...asked, ...given.map((g) => g.accountId)]);
  const commented = PullsSql.selectCommenters(
    sql,
    number,
    Projects.MAX_ITEM_REVIEWERS,
  )
    .filter((accountId) => !named.has(accountId))
    .map((accountId) => ({ accountId, word: "commented" as const }));
  return [
    ...asked.map((accountId) => ({ accountId, word: "requested" as const })),
    ...given,
    ...commented,
  ].slice(0, Projects.MAX_ITEM_REVIEWERS);
}

function receiveProjectItemsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ProjectItemsMessage,
): Promise<void> {
  switch (message.type) {
    case "project-items/facts":
      return factsStep(access.context, message);
    case "project-items/offer":
      return offerStep(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const projectItemsPolicies: Queue.Policies<ProjectItemsMessage> = {
  "project-items/facts": {
    kind: "must-not-be-lost",
    why: "One Project told that its item's issue changed (one call, idempotent: it carries the issue as it is when it runs). Queued so the write makes no call and a burst is one message per Project, its membership marked waiting meanwhile. Lost, the item's copy would be stale until the issue's next change.",
    cost: 1,
  },
  "project-items/offer": {
    kind: "must-not-be-lost",
    why: "An issue offered to one Project that adds from here by itself (one call, idempotent: the Project answers the item it already has). Queued so the write makes no call. At most MAX_AUTO_ADD_PROJECTS an event. Lost, the issue would be missing from the Project until its next change.",
    cost: 1,
  },
};

export type {
  ProjectItemsMessage as Message,
  ProjectItemsFactsMessage as FactsMessage,
};
export {
  MAX_AUTO_ADD_PROJECTS,
  offerStep,
  extrasOf,
  CHANGES_FACTS,
  factsStep,
  projectItemsPolicies as policies,
  receiveProjectItemsMessage as receive,
  recorded,
};
