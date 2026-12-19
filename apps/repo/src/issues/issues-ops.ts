// The issues aspect's ops: opening, editing, closing and locking issues, their comments, labels,
// milestones, assignees and reactions, and undo (restoring a prior version). Ported from the
// gateway's issues/store.ts and issues/routes.ts; the behavior, not the structure.
//
// Each op is one transactionSync: the change, its timeline event, its Repo event and the prior
// version it destroys all land together or not at all.
//
// Departure from backend-ops (each op calling can() itself): can() is async, and an op that awaits
// before its transaction would let another request interleave. So the route calls can() once,
// with the action GitHub's token permissions need (issues:write, issues:triage; pulls:* for a pull
// request's issue part), and passes its answer as `Issues.Acting`. The op decides the per-field
// rules (an author edits their own; labels need triage) from it, inside the transaction. Mentions
// arrive resolved to account ids, for the same reason: logins resolve through the directory.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import {
  readVersion,
  recordVersion,
  RESTORE_WINDOW_MS,
  sweepVersions,
} from "@githost/lib/versions";
import * as DefaultChecksOps from "../default-checks/default-checks-ops.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as StoredSql from "../stored/stored-sql.ts";
import * as ProjectItemsGate from "../project-items/project-items-gate.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Events from "../events/events.ts";
import { HttpError } from "@githost/lib/http-error";
import { rank, type Role } from "../repo/actions.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Notify from "../notify/notify.ts";
import type * as Repo from "../repo/repo.ts";
import * as Issues from "./issues.ts";
import * as IssuesSql from "./issues-sql.ts";
import * as IssuesTypes from "./issues-types.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { MAX_TRACKING } from "../pulls/pulls.ts";
import * as IssuesXref from "./issues-xref.ts";
import * as IssuesReach from "./issues-reach.ts";
import * as RecordText from "../record/record-text.ts";

/** Rows a sweep step purges per table: a bounded page. */
const SWEEP_PAGE = 100;

// ---- refusals ----

function notFound(what: string): never {
  throw new HttpError({ status: 404, type: "not-found", message: what });
}

function forbidden(message: string): never {
  throw new HttpError({ status: 403, type: "forbidden", message });
}

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

function conflict(message: string): never {
  throw new HttpError({ status: 409, type: "conflict", message });
}

/** Text as two readings of it compare: a form sends every line ending as CRLF. */
const evened = (text: string): string => text.replace(/\r\n?/g, "\n");

/**
 * An edit that says which text it began from (`was`) replaces that text and no other: 409 when
 * `stored` has changed since, so one person's save never silently undoes another's. An edit that
 * writes what's stored already is no conflict, and one with no `was` (GitHub's API has none)
 * replaces whatever is there. Call it inside the write's own transaction.
 */
function mustBeAsRead(
  what: string,
  stored: string,
  was: string | undefined,
  next: string,
): void {
  if (
    was !== undefined &&
    evened(stored) !== evened(was) &&
    evened(stored) !== evened(next)
  )
    conflict("the " + what + " changed since it was read");
}

function atLeast(acting: Issues.Acting, role: Role): boolean {
  return rank(acting.role) >= rank(role);
}

function isAuthor(acting: Issues.Acting, author: Repo.AccountId): boolean {
  return acting.actor.accountId === author;
}

function checkTitle(title: string): string {
  if (title.trim() === "") invalid("title cannot be blank");
  if (title.length > Issues.MAX_TITLE)
    invalid("title is longer than " + String(Issues.MAX_TITLE) + " characters");
  return title;
}

function checkBody(body: string): string {
  if (body.length > Issues.MAX_BODY)
    invalid("body is longer than " + String(Issues.MAX_BODY) + " characters");
  return body;
}

function checkColor(color: string): string {
  const c = color.replace(/^#/, "").toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(c)) invalid("color is six hex digits");
  return c;
}

function mustIssueRow(
  access: Repo.ContextAccess,
  number: number,
): IssuesSql.IssueRow {
  return (
    IssuesSql.selectRow(access.context.sql, number) ??
    notFound("issue " + String(number) + " not found")
  );
}

function mustIssue(access: Repo.ContextAccess, number: number): Issues.Val {
  return (
    IssuesSql.select(
      access.context.sql,
      access.context.entity.repoId,
      number,
    ) ?? notFound("issue " + String(number) + " not found")
  );
}

// ---- versions, events ----

/**
 * Keep `prior` as `thingId`'s next version, in the caller's transaction. Its bytes count in the
 * payer's usage: the shell's usage hand-off takes them (open with plat-actors; see repo-port.md).
 */
function keep(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  thingId: string,
  prior: unknown,
  reason: string,
  now: number,
): number {
  const kept = recordVersion(access.context.sql, IssuesSql.VERSIONS_TABLE, {
    thingId,
    prior: JSON.stringify(prior),
    actor: acting?.actor.accountId,
    reason,
    at: now,
  });
  // The repository's stored bytes count kept versions, in this same transaction.
  StoredSql.addStoredBytes(access.context.sql, kept.bytes);
  // A kept version (and the tombstone beside it) is due at the window's end: arm the sweep.
  const due = now + RESTORE_WINDOW_MS;
  if (IssuesSql.armSweep(access.context.sql, due))
    QueueSql.enqueue(
      access.context.sql,
      { type: "issues/sweep" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
  return kept.version;
}

/** The row of what `acting` does, or nobody's for githost's own. */
const actIdOf = (sql: SqlStorage, acting: Issues.Acting | null): Acts.Id =>
  acting === null ? Acts.NOBODY : ActsSql.put(sql, acting.act);

function emit(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  type: Events.Type,
  subject: Events.Subject,
  payload: { readonly [key: string]: Events.Json },
  now: number,
  mentions?: readonly Repo.AccountId[],
  teamMentions?: Notify.TeamMentions,
): void {
  // The path rule, on every write to an issue (its own events, and its comments' by `issue`): in
  // the write's transaction, so a refusal leaves nothing written.
  const issue =
    subject.kind === "issue" || subject.kind === "pull"
      ? Number(subject.id)
      : typeof payload["issue"] === "number"
        ? payload["issue"]
        : undefined;
  if (issue !== undefined)
    ProjectItemsGate.mayWriteIssue(access.context.sql, acting?.paths, issue);
  RecordEvent.event(
    access.context,
    {
      type,
      actor: acting?.actor ?? null,
      subject,
      payload,
      mentions,
      teamMentions,
    },
    now,
    { act: actIdOf(access.context.sql, acting) },
  );
}

function issueSubject(number: number): Events.Subject {
  return { kind: "issue", id: String(number) };
}

/** A timeline event and its Repo event, for an issue or a pull request's issue part. */
function happened(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  row: IssuesSql.IssueRow,
  data: Issues.EventData,
  type: Events.Type,
  now: number,
  /** What the feed's event says beside the timeline's. */
  more: { readonly [key: string]: Events.Json } = {},
): void {
  IssuesSql.insertEvent(
    access.context.sql,
    row.number,
    acting?.actor ?? null,
    data,
    now,
  );
  emit(
    access,
    acting,
    type,
    row.isPull !== 0
      ? { kind: "pull", id: String(row.number) }
      : issueSubject(row.number),
    { ...data, ...more },
    now,
  );
}

// ---- labels and assignees on an issue ----

/**
 * The live labels named, creating unknown names (as GitHub does, each with its own
 * issues.label_created), each once.
 */
function labelsNamed(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  names: readonly string[],
  now: number,
): Issues.LabelVal[] {
  const { sql, entity } = access.context;
  const out: Issues.LabelVal[] = [];
  for (const name of names) {
    if (name.trim() === "") invalid("a label name is blank");
    let label = IssuesSql.selectLabelByName(sql, entity.repoId, name);
    if (label === undefined) {
      label = IssuesSql.insertLabel(
        sql,
        entity.repoId,
        { name, color: "ededed", description: null },
        now,
      );
      emit(
        access,
        acting,
        "issues.label_created",
        labelSubject(label.labelId),
        { name },
        now,
      );
    }
    if (!out.some((l) => l.labelId === label.labelId)) out.push(label);
  }
  return out;
}

/** Set an issue's labels to `want`, with a version and a timeline event per change. */
function setLabels(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  row: IssuesSql.IssueRow,
  want: readonly Issues.LabelVal[],
  now: number,
): void {
  const { sql, entity } = access.context;
  if (want.length > Issues.MAX_LABELS)
    invalid("an issue has at most " + String(Issues.MAX_LABELS) + " labels");
  const have = IssuesSql.selectIssueLabels(sql, entity.repoId, row.number);
  const add = want.filter((l) => !have.some((h) => h.labelId === l.labelId));
  const drop = have.filter((h) => !want.some((l) => l.labelId === h.labelId));
  if (add.length === 0 && drop.length === 0) return;
  keep(
    access,
    acting,
    "issue/" + String(row.number) + "/labels",
    have.map((l) => l.labelId),
    "labels",
    now,
  );
  for (const l of drop) {
    IssuesSql.deleteIssueLabel(sql, row.number, l.labelId);
    happened(
      access,
      acting,
      row,
      { event: "unlabeled", label: { name: l.name, color: l.color } },
      row.isPull !== 0 ? "pulls.unlabeled" : "issues.unlabeled",
      now,
    );
  }
  for (const l of add) {
    IssuesSql.insertIssueLabel(sql, row.number, l.labelId);
    happened(
      access,
      acting,
      row,
      { event: "labeled", label: { name: l.name, color: l.color } },
      row.isPull !== 0 ? "pulls.labeled" : "issues.labeled",
      now,
    );
  }
  IssuesSql.update(sql, { number: row.number, updatedAt: now });
}

/**
 * Set an issue's assignees, with a version and a timeline event per change. `handedFrom`: a retired
 * agent's work, handed back (agent-work's handBack), which each event names.
 */
function setAssignees(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  row: IssuesSql.IssueRow,
  want: readonly Repo.AccountId[],
  now: number,
  handedFrom: Issues.HandedFrom | null = null,
): void {
  const from = handedFrom === null ? {} : { handedFrom };
  const { sql } = access.context;
  const unique = [...new Set(want)];
  if (unique.length > Issues.MAX_ASSIGNEES)
    invalid(
      "an issue has at most " + String(Issues.MAX_ASSIGNEES) + " assignees",
    );
  const have = IssuesSql.selectAssignees(sql, row.number);
  const add = unique.filter((a) => !have.includes(a));
  const drop = have.filter((a) => !unique.includes(a));
  if (add.length === 0 && drop.length === 0) return;
  keep(
    access,
    acting,
    "issue/" + String(row.number) + "/assignees",
    have,
    "assignees",
    now,
  );
  for (const a of drop) {
    IssuesSql.deleteAssignee(sql, row.number, a);
    happened(
      access,
      acting,
      row,
      { event: "unassigned", assignee: a, ...from },
      row.isPull !== 0 ? "pulls.unassigned" : "issues.unassigned",
      now,
    );
  }
  for (const a of add) {
    IssuesSql.insertAssignee(sql, row.number, a, actIdOf(sql, acting));
    happened(
      access,
      acting,
      row,
      { event: "assigned", assignee: a, ...from },
      row.isPull !== 0 ? "pulls.assigned" : "issues.assigned",
      now,
    );
  }
  IssuesSql.update(sql, { number: row.number, updatedAt: now });
}

/** Set or clear an issue's milestone (a live one), with a version and a timeline event. */
/** An issue's type set (by name, held and enabled) or taken off (null), with GitHub's events. */
function setIssueType(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  row: IssuesSql.IssueRow,
  name: Issues.TypeRef | null,
  now: number,
): void {
  const { sql } = access.context;
  const current =
    row.typeId === null ? undefined : IssuesSql.selectHeldType(sql, row.typeId);
  const next = name === null ? undefined : IssuesTypes.mustType(access, name);
  if ((next?.typeId ?? null) === row.typeId) return;
  IssuesSql.setType(sql, row.number, next?.typeId ?? null);
  IssuesSql.update(sql, { number: row.number, updatedAt: now });
  happened(
    access,
    acting,
    row,
    {
      event:
        next === undefined
          ? "issue_type_removed"
          : row.typeId === null
            ? "issue_type_added"
            : "issue_type_changed",
      typeName: next?.name ?? null,
      fromName: current?.name ?? null,
    },
    next === undefined ? "issues.untyped" : "issues.typed",
    now,
  );
}

function setMilestone(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  row: IssuesSql.IssueRow,
  milestone: number | null,
  now: number,
): void {
  const { sql, entity } = access.context;
  const current =
    row.milestone === null
      ? undefined
      : IssuesSql.selectMilestone(sql, entity.repoId, row.milestone);
  const next =
    milestone === null
      ? undefined
      : (IssuesSql.selectMilestone(sql, entity.repoId, milestone) ??
        invalid("milestone " + String(milestone) + " does not exist"));
  if (current?.number === next?.number) return;
  keep(
    access,
    acting,
    "issue/" + String(row.number) + "/milestone",
    row.milestone,
    "milestone",
    now,
  );
  IssuesSql.update(sql, {
    number: row.number,
    milestone: next?.number ?? null,
    updatedAt: now,
  });
  const shown = next ?? current;
  if (shown !== undefined)
    happened(
      access,
      acting,
      row,
      {
        event: next === undefined ? "demilestoned" : "milestoned",
        milestone: { number: shown.number, title: shown.title },
      },
      row.isPull !== 0
        ? next === undefined
          ? "pulls.demilestoned"
          : "pulls.milestoned"
        : next === undefined
          ? "issues.demilestoned"
          : "issues.milestoned",
      now,
    );
}

/** What a close or reopen sets: the stored fields and the event. */
interface StateChange {
  readonly state: Issues.State;
  readonly stateReason: Issues.StateReason | null;
  /** A commit or pull request that closed it. */
  readonly commitOid?: Repo.Oid | undefined;
  readonly pull?: number | undefined;
  /** The merge commit of a pull request its merge closes: the feed's pulls.closed says merged, and it. */
  readonly mergedAs?: Repo.Oid | undefined;
}

/**
 * Close or reopen. A closed issue given another reason keeps its state and takes the reason. The
 * prior state is kept as a version. Pull requests close through here too (their issue part); a
 * merge sets `mergedAt` itself.
 */
function setState(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  row: IssuesSql.IssueRow,
  change: StateChange,
  now: number,
): void {
  const { sql } = access.context;
  if (row.state === change.state) {
    if (
      change.state === "closed" &&
      change.stateReason !== null &&
      change.stateReason !== row.stateReason
    ) {
      keep(
        access,
        acting,
        "issue/" + String(row.number) + "/state",
        stateOf(row),
        "state",
        now,
      );
      IssuesSql.update(sql, {
        number: row.number,
        stateReason: change.stateReason,
        updatedAt: now,
      });
    }
    return;
  }
  keep(
    access,
    acting,
    "issue/" + String(row.number) + "/state",
    stateOf(row),
    "state",
    now,
  );
  const closing = change.state === "closed";
  IssuesSql.update(sql, {
    number: row.number,
    state: change.state,
    stateReason: closing
      ? (change.stateReason ?? "completed")
      : row.isPull !== 0
        ? null
        : "reopened",
    closedAt: closing ? now : null,
    closedBy: closing ? (acting?.actor ?? null) : null,
    updatedAt: now,
  });
  DefaultChecksOps.itemChanged(access.context, row.number, now);
  // A pull request closed or merged: merged, its overlaps row goes; either way the pull requests its
  // check named are checked again.
  if (closing && row.isPull !== 0) {
    OverlapsOps.pullClosed(
      access,
      row.number,
      change.mergedAs !== undefined,
      now,
    );
  }
  happened(
    access,
    acting,
    row,
    closing
      ? {
          event: "closed",
          stateReason:
            row.isPull !== 0 ? null : (change.stateReason ?? "completed"),
          commitOid: change.commitOid ?? null,
          pull: change.pull ?? null,
        }
      : { event: "reopened" },
    row.isPull !== 0
      ? closing
        ? "pulls.closed"
        : "pulls.reopened"
      : closing
        ? "issues.closed"
        : "issues.reopened",
    now,
    closing && change.mergedAs !== undefined
      ? { merged: true, commitOid: change.mergedAs }
      : {},
  );
}

/** A numbered issue moved on the repository's board: where to (undefined: stays), and its order. */
interface BoardPlace {
  readonly number: number;
  /** The column; null takes it out of the one it was moved to (where its state stands it). */
  readonly column?: string | null | undefined;
  /** Its order in the column, a number as text, as a file's rank; null clears it. */
  readonly rank?: string | null | undefined;
  /** Whom it's for, replacing who was (a move between assignees' lanes), checked by the caller. */
  readonly assignees?: readonly Repo.AccountId[] | undefined;
}

/**
 * PATCH /record/cards' numbered issues (projects-ux, agreed with product-head 2026-12-16): each
 * issue's column and rank on the repository's board, kept on the issue as GitHub Projects keeps its
 * Status. Moving into `closed` (the board's closed column) closes it and moving out of it reopens
 * it, as a file's state does, through setState, so its events and the reopen rules are the Close
 * button's; any other column change says so in its timeline; a lane move sets its assignees, as
 * the issue's own do. Triage, as labels are. One transaction for them all.
 */
function placeOnBoard(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  places: readonly BoardPlace[],
  /** The board's closed column, and its first open one: where an open issue never moved stands. */
  columns: { readonly closed: string | null; readonly first: string | null },
  now: number,
): void {
  const { closed } = columns;
  if (!atLeast(acting, "triage"))
    forbidden("moving an issue on the board needs triage access");
  const { sql } = access.context;
  access.context.storage.transactionSync(() => {
    for (const p of places) {
      let row = mustIssueRow(access, p.number);
      if (row.isPull !== 0)
        invalid(`#${String(p.number)} is a pull request, which isn't a card`);
      const column = p.column;
      if (column !== undefined) {
        const closing = column !== null && column === closed;
        if (closing !== (row.state === "closed")) {
          if (!closing) mayReopen(access, row);
          setState(
            access,
            acting,
            row,
            closing
              ? { state: "closed", stateReason: "completed" }
              : { state: "open", stateReason: null },
            now,
          );
          row = mustIssueRow(access, p.number);
        }
        const kept = closing ? null : column;
        if (kept !== row.boardState) {
          IssuesSql.update(sql, {
            number: row.number,
            boardState: kept,
            updatedAt: now,
          });
          if (kept !== null && row.state === "open")
            IssuesSql.insertEvent(
              sql,
              row.number,
              acting.actor,
              {
                event: "moved_columns_in_project",
                column: kept,
                from: row.boardState ?? columns.first,
              },
              now,
            );
        }
      }
      if (p.assignees !== undefined)
        setAssignees(
          access,
          acting,
          mustIssueRow(access, p.number),
          p.assignees,
          now,
        );
      if (p.rank !== undefined) {
        if (p.rank !== null && !Number.isFinite(Number(p.rank)))
          invalid(`a rank is a number: ${p.rank}`);
        IssuesSql.update(sql, {
          number: p.number,
          boardRank: p.rank,
          updatedAt: now,
        });
      }
    }
  });
}

/** The stored state fields, as a version keeps them. */
interface StoredState {
  readonly state: string;
  readonly stateReason: string | null;
  readonly closedAt: number | null;
  readonly closedById: number | null;
  readonly closedByOwnerId: number | null;
}

function stateOf(row: IssuesSql.IssueRow): StoredState {
  return {
    state: row.state,
    stateReason: row.stateReason,
    closedAt: row.closedAt,
    closedById: row.closedById,
    closedByOwnerId: row.closedByOwnerId,
  };
}

// ---- issues ----

/** What opening needs beyond the create: who's mentioned in the body, resolved to ids. */
interface IssueOpen {
  readonly create: Issues.Create;
  readonly mentions: readonly Repo.AccountId[];
  /** The members of the teams the body mentions (NotifyTeams.expand). */
  readonly teamMentions?: Notify.TeamMentions | undefined;
}

/** What any new issue needs, in a file or here: issues turned on, a title, and text within bounds. */
function checkOpen(
  context: Repo.Context,
  create: Issues.Create,
): { readonly title: string; readonly body: string } {
  const title = checkTitle(create.title);
  const body = checkBody(create.body ?? "");
  if (!context.entity.settings.hasIssues)
    forbidden("issues are turned off for this repository");
  return { title, body };
}

/**
 * POST /issues. Labels, assignees and a milestone are set only for a caller with triage; others'
 * are dropped silently, as GitHub does.
 */
function openIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  open: IssueOpen,
  now: number,
): Issues.Val {
  const { context } = access;
  const { create } = open;
  const { title, body } = checkOpen(context, create);
  return context.storage.transactionSync(() => {
    const number = IssuesSql.allocateNumber(context.sql, "issue", null, now);
    IssuesSql.insert(context.sql, {
      repoId: context.entity.repoId,
      number,
      title,
      body,
      author: acting.actor,
      isPull: false,
      authorRelation: acting.relation,
      milestone: null,
      createdAt: now,
    });
    IssuesSql.insertMentions(context.sql, number, open.mentions);
    IssuesXref.outgoing(
      context,
      acting,
      { number, title, isPull: false },
      body,
      now,
    );
    emit(
      access,
      acting,
      "issues.opened",
      issueSubject(number),
      { title },
      now,
      open.mentions,
      open.teamMentions,
    );
    if (atLeast(acting, "triage")) {
      const row = mustIssueRow(access, number);
      if (create.milestone !== undefined && create.milestone !== null)
        setMilestone(access, acting, row, create.milestone, now);
      if (create.type !== undefined && create.type !== null && row.isPull === 0)
        setIssueType(access, acting, row, create.type, now);
      if (create.labels !== undefined && create.labels.length > 0)
        setLabels(
          access,
          acting,
          row,
          labelsNamed(access, acting, create.labels, now),
          now,
        );
      if (create.assignees !== undefined && create.assignees.length > 0)
        setAssignees(access, acting, row, create.assignees, now);
    }
    return mustIssue(access, number);
  });
}

/** What an edit needs beyond the patch: who a new body mentions, resolved to ids. */
interface IssueEdit {
  readonly number: number;
  readonly patch: Issues.Patch;
  readonly mentions: readonly Repo.AccountId[];
  /** The members of the teams it newly mentions (NotifyTeams.expand). */
  readonly teamMentions?: Notify.TeamMentions | undefined;
}

/**
 * PATCH /issues/:n. Title, body and state: the author or triage. Labels, assignees and milestone:
 * triage. Every field it changes keeps its prior value as a version.
 */
function editIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  edit: IssueEdit,
  now: number,
): Issues.Val {
  return access.context.storage.transactionSync(() =>
    applyIssueEdit(access, acting, edit, now),
  );
}

/** What promoting needs beyond the promotion: who the new issue's body mentions, resolved to ids. */
interface IssuePromote {
  readonly number: number;
  readonly promotion: Issues.Promotion;
  readonly mentions: readonly Repo.AccountId[];
  /** The members of the teams it newly mentions (NotifyTeams.expand). */
  readonly teamMentions?: Notify.TeamMentions | undefined;
}

/**
 * POST /issues/:n/promote: an unticked checklist item of an issue's body made an issue of its own,
 * and the item a plain line naming it (`- Ship it (#12)`), in one transaction. The body is read
 * here, so nothing changes under it, and its prior text is kept as any edit's is. It edits the
 * issue, so it's for the author or triage. The new issue's timeline says which issue named it, as
 * another repository's mention would. Making it that issue's sub-issue is issues-subs.ts promoteItem's.
 */
function promoteItem(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  promote: IssuePromote,
  now: number,
): number {
  const { context } = access;
  const { promotion } = promote;
  const item = promotion.item.trim();
  if (item === "" || item.length > Issues.MAX_ITEM)
    invalid("item is 1 to " + String(Issues.MAX_ITEM) + " characters");
  return context.storage.transactionSync(() => {
    const row = mustIssueRow(access, promote.number);
    const name = "#" + String(row.number);
    if (row.isPull !== 0)
      invalid(name + " is a pull request: only an issue's items are promoted");
    const child = openIssue(
      access,
      acting,
      {
        create: {
          title: (promotion.title ?? item).trim(),
          body: promotion.body ?? "",
        },
        mentions: promote.mentions,
        teamMentions: promote.teamMentions,
      },
      now,
    );
    // Either refusal below takes the new issue back with it.
    const body =
      RecordText.numberItem(row.body, item, child.number) ??
      invalid(name + ' has no unticked checklist item "' + item + '"');
    applyIssueEdit(
      access,
      acting,
      { number: row.number, patch: { body }, mentions: [] },
      now,
    );
    // The edit's own reference already says it, unless the body names more than one text records.
    IssuesXref.received(
      context,
      child.number,
      {
        repoId: context.entity.repoId,
        number: row.number,
        isPull: false,
        said: {
          title: row.title,
          sentence:
            "Promoted " +
            name +
            ' "' +
            item +
            '" to #' +
            String(child.number) +
            ".",
        },
      },
      now,
      { actor: acting.actor, act: ActsSql.put(context.sql, acting.act) },
    );
    return child.number;
  });
}

/**
 * Reopening a pull request, by any route (PATCH /issues/:n or /pulls/:n): never a merged one, nor
 * one whose commits a removal let go of (packs/removal-ops.ts: it keeps none of them, so open it
 * would show what isn't there), and not past MAX_TRACKING open pulls on its head branch (a push
 * moves each, all in that push).
 */
function mayReopen(access: Repo.ContextAccess, row: IssuesSql.IssueRow): void {
  const { sql } = access.context;
  const pull = PullsSql.selectRow(sql, row.number);
  if (pull === undefined) return;
  if (pull.mergedAt !== null)
    invalid("a merged pull request cannot be reopened");
  if (PullsSql.isLetGo(sql, row.number))
    invalid(
      "this pull request's commits were removed for good: it cannot be reopened",
    );
  // A proposal heads no branch, so no push moves it with others.
  if (pull.topic !== null) return;
  const heads = PullsSql.selectOpenPullsWithHead(
    sql,
    pull.headRepoId,
    pull.headRef,
    MAX_TRACKING,
  );
  if (heads.length >= MAX_TRACKING)
    invalid(
      "a branch heads at most " + String(MAX_TRACKING) + " open pull requests",
    );
}

/**
 * editIssue's work, inside the caller's transaction: the pulls aspect edits a pull request's
 * issue part with it, in the same transaction as the pull's own fields.
 */
function applyIssueEdit(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  edit: IssueEdit,
  now: number,
): Issues.Val {
  const { context } = access;
  const { patch } = edit;
  const title = patch.title === undefined ? undefined : checkTitle(patch.title);
  const body = patch.body === undefined ? undefined : checkBody(patch.body);
  {
    let row = mustIssueRow(access, edit.number);
    const triage = atLeast(acting, "triage");
    const own = isAuthor(acting, row.authorId);
    if (
      (title !== undefined ||
        body !== undefined ||
        patch.state !== undefined) &&
      !triage &&
      !own
    )
      forbidden("only the author or someone with triage access can edit this");
    if (
      (patch.labels !== undefined ||
        patch.assignees !== undefined ||
        patch.milestone !== undefined ||
        patch.type !== undefined) &&
      !triage
    )
      forbidden("labels, assignees, milestones and types need triage access");
    if (patch.type !== undefined && row.isPull !== 0)
      invalid("a pull request has no issue type");
    if (patch.state === "open" && row.state === "closed")
      mayReopen(access, row);
    if (title !== undefined)
      mustBeAsRead("title", row.title, patch.titleWas, title);
    if (body !== undefined)
      mustBeAsRead("description", row.body, patch.bodyWas, body);
    const changes: { [key: string]: Events.Json } = {};
    let named: readonly Repo.AccountId[] = [];
    if (title !== undefined && title !== row.title) {
      keep(
        access,
        acting,
        "issue/" + String(row.number) + "/title",
        row.title,
        "edit",
        now,
      );
      IssuesSql.update(context.sql, {
        number: row.number,
        title,
        updatedAt: now,
      });
      DefaultChecksOps.itemChanged(context, row.number, now);
      happened(
        access,
        acting,
        row,
        { event: "renamed", from: row.title, to: title },
        row.isPull !== 0 ? "pulls.renamed" : "issues.renamed",
        now,
      );
      changes.title = { from: row.title };
    }
    if (body !== undefined && body !== row.body) {
      const version = keep(
        access,
        acting,
        "issue/" + String(row.number) + "/body",
        row.body,
        "edit",
        now,
      );
      IssuesSql.update(context.sql, {
        number: row.number,
        body,
        updatedAt: now,
      });
      named = IssuesSql.insertMentions(context.sql, row.number, edit.mentions);
      IssuesXref.outgoing(
        context,
        acting,
        {
          number: row.number,
          title: title ?? row.title,
          isPull: row.isPull !== 0,
        },
        body,
        now,
      );
      IssuesXref.rewritten(
        context,
        acting,
        {
          number: row.number,
          title: title ?? row.title,
          isPull: row.isPull !== 0,
        },
        row.body,
        body,
        now,
      );
      // The version it kept, never the words: anyone who reads here reads the event.
      changes.body = { version };
    }
    if (Object.keys(changes).length > 0)
      emit(
        access,
        acting,
        row.isPull !== 0 ? "pulls.edited" : "issues.edited",
        row.isPull !== 0
          ? { kind: "pull", id: String(row.number) }
          : issueSubject(row.number),
        // `named`: whom it names that nothing here had, so notify tells each of them once.
        { changes, named: [...named] },
        now,
        edit.mentions,
        edit.teamMentions,
      );
    row = mustIssueRow(access, edit.number);
    if (patch.state !== undefined)
      setState(
        access,
        acting,
        row,
        { state: patch.state, stateReason: patch.stateReason ?? null },
        now,
      );
    else if (patch.stateReason !== undefined && patch.stateReason !== null)
      setState(
        access,
        acting,
        row,
        {
          state: row.state === "closed" ? "closed" : "open",
          stateReason: patch.stateReason,
        },
        now,
      );
    if (patch.milestone !== undefined)
      setMilestone(
        access,
        acting,
        mustIssueRow(access, edit.number),
        patch.milestone,
        now,
      );
    if (patch.type !== undefined)
      setIssueType(
        access,
        acting,
        mustIssueRow(access, edit.number),
        patch.type,
        now,
      );
    if (patch.labels !== undefined)
      setLabels(
        access,
        acting,
        mustIssueRow(access, edit.number),
        labelsNamed(access, acting, patch.labels, now),
        now,
      );
    if (patch.assignees !== undefined)
      setAssignees(
        access,
        acting,
        mustIssueRow(access, edit.number),
        patch.assignees,
        now,
      );
    return mustIssue(access, edit.number);
  }
}

/** POST /issues/:n/labels (add) and DELETE /issues/:n/labels/:name (remove). Triage. */
function labelIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  names: readonly string[],
  mode: "add" | "remove",
  now: number,
): Issues.Val {
  if (!atLeast(acting, "triage")) forbidden("labels need triage access");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const row = mustIssueRow(access, number);
    const have = IssuesSql.selectIssueLabels(
      context.sql,
      context.entity.repoId,
      number,
    );
    let want: Issues.LabelVal[];
    if (mode === "add")
      want = [...have, ...labelsNamed(access, acting, names, now)];
    else {
      const drop = names.map(
        (n) =>
          have.find((l) => l.name.toLowerCase() === n.toLowerCase()) ??
          notFound("label " + n + " is not on this issue"),
      );
      want = have.filter((l) => !drop.some((d) => d.labelId === l.labelId));
    }
    setLabels(access, acting, row, want, now);
    return mustIssue(access, number);
  });
}

/** POST/DELETE /issues/:n/assignees. Triage, or a person assigning only themselves… is triage too. */
function assignIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  accounts: readonly Repo.AccountId[],
  mode: "add" | "remove",
  now: number,
): Issues.Val {
  if (!atLeast(acting, "triage")) forbidden("assignees need triage access");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const row = mustIssueRow(access, number);
    const have = IssuesSql.selectAssignees(context.sql, number);
    const want =
      mode === "add"
        ? [...have, ...accounts]
        : have.filter((a) => !accounts.includes(a));
    setAssignees(access, acting, row, want, now);
    return mustIssue(access, number);
  });
}

/** PUT/DELETE /issues/:n/lock. Triage. */
function lockIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  lock: Issues.Lock,
  now: number,
): Issues.Val {
  if (!atLeast(acting, "triage")) forbidden("locking needs triage access");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const row = mustIssueRow(access, number);
    if ((row.locked !== 0) === lock.locked) return mustIssue(access, number);
    keep(
      access,
      acting,
      "issue/" + String(number) + "/lock",
      { locked: row.locked !== 0, lockReason: row.lockReason },
      "lock",
      now,
    );
    IssuesSql.update(context.sql, {
      number,
      locked: lock.locked,
      lockReason: lock.locked ? (lock.reason ?? null) : null,
      updatedAt: now,
    });
    happened(
      access,
      acting,
      row,
      lock.locked
        ? { event: "locked", lockReason: lock.reason ?? null }
        : { event: "unlocked" },
      row.isPull !== 0
        ? lock.locked
          ? "pulls.locked"
          : "pulls.unlocked"
        : lock.locked
          ? "issues.locked"
          : "issues.unlocked",
      now,
    );
    return mustIssue(access, number);
  });
}

// ---- comments ----

interface CommentPost {
  readonly number: number;
  readonly body: string;
  readonly mentions: readonly Repo.AccountId[];
  /** The only ones asked to look now, and everyone else hears it at their next pause: a mod's. */
  readonly now?: readonly Repo.AccountId[];
  /** The members of the teams the comment mentions (NotifyTeams.expand). */
  readonly teamMentions?: Notify.TeamMentions | undefined;
}

/** POST /issues/:n/comments. A locked conversation takes comments only from write access up. */
function commentOn(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  post: CommentPost,
  now: number,
): Issues.CommentVal {
  const body = checkBody(post.body);
  if (body.trim() === "") invalid("body cannot be blank");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const row = mustIssueRow(access, post.number);
    if (row.locked !== 0 && !atLeast(acting, "write"))
      forbidden("this conversation is locked");
    const reach = IssuesReach.judgeReach(post.now ?? post.mentions);
    const comment = IssuesSql.insertComment(
      context.sql,
      context.entity.repoId,
      {
        issue: post.number,
        author: acting.actor,
        authorRelation: acting.relation,
        body,
        createdAt: now,
        reach,
      },
    );
    IssuesSql.insertMentions(context.sql, post.number, post.mentions);
    IssuesXref.outgoing(
      context,
      acting,
      {
        number: row.number,
        title: row.title,
        isPull: row.isPull !== 0,
        commentId: comment.commentId,
      },
      body,
      now,
    );
    IssuesSql.update(context.sql, {
      number: post.number,
      commentsDelta: 1,
      updatedAt: now,
    });
    const told = IssuesReach.payloadReach(reach);
    emit(
      access,
      acting,
      "issues.comment_created",
      { kind: "issue-comment", id: String(comment.commentId) },
      {
        issue: post.number,
        isPull: row.isPull !== 0,
        // How each mentioned agent hears it, for notify: {"<account id>": "now" | "send"}.
        // A mod's says how everyone else does too.
        ...(post.now !== undefined
          ? { reach: IssuesReach.waitingReach(reach) }
          : told === undefined
            ? {}
            : { reach: told }),
      },
      now,
      post.mentions,
      post.teamMentions,
    );
    return comment;
  });
}

function mustCommentRow(
  access: Repo.ContextAccess,
  commentId: number,
): IssuesSql.CommentRow {
  const row = IssuesSql.selectCommentRow(access.context.sql, commentId);
  if (row === undefined || row.deletedAt !== null)
    notFound("comment " + String(commentId) + " not found");
  return row;
}

interface CommentEdit {
  readonly commentId: number;
  readonly body: string;
  /** The text the edit began from (mustBeAsRead). */
  readonly bodyWas?: string | undefined;
  readonly mentions: readonly Repo.AccountId[];
}

/** PATCH /issues/comments/:id. The comment's author or triage; the prior body is kept. */
function editComment(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  edit: CommentEdit,
  now: number,
): Issues.CommentVal {
  const body = checkBody(edit.body);
  if (body.trim() === "") invalid("body cannot be blank");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const row = mustCommentRow(access, edit.commentId);
    if (!isAuthor(acting, row.authorId) && !atLeast(acting, "triage"))
      forbidden("only the comment's author or someone with triage access");
    mustBeAsRead("comment", row.body, edit.bodyWas, body);
    if (row.body !== body) {
      const version = keep(
        access,
        acting,
        "comment/" + String(row.commentId),
        row.body,
        "edit",
        now,
      );
      // A comment stamped ahead of the clock (a pull's turn) still reads as edited after it.
      IssuesSql.updateCommentBody(
        context.sql,
        row.commentId,
        body,
        Math.max(now, row.createdAt + 1),
      );
      IssuesSql.insertMentions(context.sql, row.number, edit.mentions);
      const issue = IssuesSql.selectRow(context.sql, row.number);
      if (issue !== undefined) {
        const source = {
          number: issue.number,
          title: issue.title,
          isPull: issue.isPull !== 0,
          commentId: row.commentId,
        };
        IssuesXref.outgoing(context, acting, source, body, now);
        IssuesXref.rewritten(context, acting, source, row.body, body, now);
      }
      IssuesSql.update(context.sql, { number: row.number, updatedAt: now });
      emit(
        access,
        acting,
        "issues.comment_edited",
        { kind: "issue-comment", id: String(row.commentId) },
        { issue: row.number, changes: { body: { version } } },
        now,
        edit.mentions,
      );
    }
    return (
      IssuesSql.selectComment(
        context.sql,
        context.entity.repoId,
        row.commentId,
      ) ?? notFound("comment " + String(row.commentId) + " not found")
    );
  });
}

/**
 * DELETE /issues/comments/:id. The comment's author or triage. The comment becomes a tombstone,
 * restorable for the window, and its reactions stay with it.
 */
function deleteComment(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  commentId: number,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const row = mustCommentRow(access, commentId);
    if (!isAuthor(acting, row.authorId) && !atLeast(acting, "triage"))
      forbidden("only the comment's author or someone with triage access");
    keep(
      access,
      acting,
      "comment/" + String(commentId),
      row.body,
      "delete",
      now,
    );
    IssuesSql.markCommentDeleted(
      context.sql,
      commentId,
      now,
      acting.actor.accountId,
    );
    const issue = IssuesSql.selectRow(context.sql, row.number);
    if (issue !== undefined)
      IssuesXref.rewritten(
        context,
        acting,
        {
          number: issue.number,
          title: issue.title,
          isPull: issue.isPull !== 0,
          commentId,
        },
        row.body,
        "",
        now,
      );
    IssuesSql.update(context.sql, {
      number: row.number,
      commentsDelta: -1,
      updatedAt: now,
    });
    emit(
      access,
      acting,
      "issues.comment_deleted",
      { kind: "issue-comment", id: String(commentId) },
      { issue: row.number },
      now,
    );
  });
}

// ---- reactions ----

interface ReactionChange {
  readonly subject: Issues.ReactionSubject;
  readonly subjectId: number;
  readonly content: Issues.Reaction;
}

/** The issue number a reaction's subject belongs to; refuses a missing subject. */
function reactionIssue(
  access: Repo.ContextAccess,
  change: ReactionChange,
): number {
  if (change.subject === "issue")
    return mustIssueRow(access, change.subjectId).number;
  if (change.subject === "issue-comment")
    return mustCommentRow(access, change.subjectId).number;
  // A review comment is the pulls aspect's: PullsOps checks it, then calls react itself.
  return 0;
}

/** POST …/reactions: whether it's new (a repeat answers the existing one, as GitHub's 200). */
function react(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  change: ReactionChange,
  now: number,
): boolean {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const number = reactionIssue(access, change);
    if (number !== 0) {
      const row = mustIssueRow(access, number);
      if (row.locked !== 0 && !atLeast(acting, "write"))
        forbidden("this conversation is locked");
    }
    const added = IssuesSql.insertReaction(context.sql, {
      subject: change.subject,
      subjectId: change.subjectId,
      account: acting.actor.accountId,
      content: change.content,
      at: now,
    });
    if (added) {
      if (number !== 0)
        IssuesSql.update(context.sql, { number, updatedAt: now });
      emit(
        access,
        acting,
        "issues.reaction_created",
        { kind: change.subject, id: String(change.subjectId) },
        { content: change.content },
        now,
      );
    }
    return added;
  });
}

/**
 * DELETE …/reactions: a person removes their own. Not versioned: reacting again sets it back, and
 * the event log keeps it.
 */
function unreact(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  change: ReactionChange,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const number = reactionIssue(access, change);
    const removed = IssuesSql.deleteReaction(
      context.sql,
      change.subject,
      change.subjectId,
      acting.actor.accountId,
      change.content,
    );
    if (!removed) notFound("reaction not found");
    if (number !== 0) IssuesSql.update(context.sql, { number, updatedAt: now });
    emit(
      access,
      acting,
      "issues.reaction_deleted",
      { kind: change.subject, id: String(change.subjectId) },
      { content: change.content },
      now,
    );
  });
}

// ---- labels and milestones ----

function labelSubject(labelId: number): Events.Subject {
  return { kind: "label", id: String(labelId) };
}

/** PUT /labels/:name: create, or edit (a rename too). Triage. An edit keeps the prior label. */
function saveLabel(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  save: Issues.LabelSave,
  now: number,
): Issues.LabelVal {
  if (!atLeast(acting, "triage")) forbidden("labels need triage access");
  const { context } = access;
  const { sql, entity } = context;
  return context.storage.transactionSync(() => {
    const current = IssuesSql.selectLabelByName(sql, entity.repoId, save.name);
    const name = save.newName ?? save.name;
    if (name.trim() === "") invalid("name cannot be blank");
    const taken = IssuesSql.selectLabelByName(sql, entity.repoId, name);
    if (taken !== undefined && taken.labelId !== current?.labelId)
      conflict("a label named " + name + " exists");
    if (current === undefined) {
      const made = IssuesSql.insertLabel(
        sql,
        entity.repoId,
        {
          name,
          color: checkColor(save.color ?? "ededed"),
          description: save.description ?? null,
        },
        now,
      );
      emit(
        access,
        acting,
        "issues.label_created",
        labelSubject(made.labelId),
        { name },
        now,
      );
      return made;
    }
    const next: Issues.LabelDef = {
      name,
      color: save.color === undefined ? current.color : checkColor(save.color),
      description:
        save.description === undefined ? current.description : save.description,
    };
    if (
      next.name === current.name &&
      next.color === current.color &&
      next.description === current.description
    )
      return current;
    keep(
      access,
      acting,
      "label/" + String(current.labelId),
      {
        name: current.name,
        color: current.color,
        description: current.description,
      },
      "edit",
      now,
    );
    const saved = IssuesSql.updateLabel(sql, entity.repoId, {
      repoId: entity.repoId,
      labelId: current.labelId,
      ...next,
    });
    IssuesSql.touchIssuesWith(sql, { labelId: current.labelId }, now);
    emit(
      access,
      acting,
      "issues.label_edited",
      labelSubject(current.labelId),
      {
        name,
        from: { name: current.name, color: current.color },
        // GitHub's: each field the edit changed, with what it was.
        changes: {
          ...(next.name === current.name
            ? {}
            : { name: { from: current.name } }),
          ...(next.color === current.color
            ? {}
            : { color: { from: current.color } }),
          ...(next.description === current.description
            ? {}
            : { description: { from: current.description } }),
        },
      },
      now,
    );
    return saved;
  });
}

/**
 * DELETE /labels/:name. Triage. A tombstone: every issue keeps it, hidden, and a restore puts it
 * back on all of them at once.
 */
function deleteLabel(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  name: string,
  now: number,
): void {
  if (!atLeast(acting, "triage")) forbidden("labels need triage access");
  const { context } = access;
  context.storage.transactionSync(() => {
    const label =
      IssuesSql.selectLabelByName(context.sql, context.entity.repoId, name) ??
      notFound("label " + name + " not found");
    keep(
      access,
      acting,
      "label/" + String(label.labelId),
      { name: label.name, color: label.color, description: label.description },
      "delete",
      now,
    );
    IssuesSql.markLabelDeleted(context.sql, label.labelId, now);
    IssuesSql.touchIssuesWith(context.sql, { labelId: label.labelId }, now);
    emit(
      access,
      acting,
      "issues.label_deleted",
      labelSubject(label.labelId),
      { name },
      now,
    );
  });
}

function milestoneSubject(number: number): Events.Subject {
  return { kind: "milestone", id: String(number) };
}

/** POST /milestones (no number) or PATCH /milestones/:n. Triage. An edit keeps the prior one. */
function saveMilestone(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  save: Issues.MilestoneSave,
  now: number,
): Issues.MilestoneVal {
  if (!atLeast(acting, "triage")) forbidden("milestones need triage access");
  const { context } = access;
  const { sql, entity } = context;
  return context.storage.transactionSync(() => {
    const current =
      save.number === undefined
        ? undefined
        : (IssuesSql.selectMilestone(sql, entity.repoId, save.number) ??
          notFound("milestone " + String(save.number) + " not found"));
    const title = save.title ?? current?.title;
    if (title === undefined || title.trim() === "")
      invalid("title cannot be blank");
    const taken = IssuesSql.selectMilestoneByTitle(sql, entity.repoId, title);
    if (taken !== undefined && taken.number !== current?.number)
      conflict("a milestone titled " + title + " exists");
    if (current === undefined) {
      const number = IssuesSql.insertMilestone(
        sql,
        {
          title,
          description: save.description ?? null,
          dueOn: save.dueOn ?? null,
          state: save.state ?? "open",
          creator: acting.actor,
        },
        now,
      );
      emit(
        access,
        acting,
        "issues.milestone_created",
        milestoneSubject(number),
        { title },
        now,
      );
      return (
        IssuesSql.selectMilestone(sql, entity.repoId, number) ??
        notFound("milestone " + String(number) + " not found")
      );
    }
    const state = save.state ?? current.state;
    keep(
      access,
      acting,
      "milestone/" + String(current.number),
      {
        title: current.title,
        description: current.description,
        dueOn: current.dueOn,
        state: current.state,
        closedAt: current.closedAt,
      },
      "edit",
      now,
    );
    IssuesSql.updateMilestone(
      sql,
      {
        repoId: entity.repoId,
        number: current.number,
        title,
        description:
          save.description === undefined
            ? current.description
            : save.description,
        dueOn: save.dueOn === undefined ? current.dueOn : save.dueOn,
        state,
        closedAt: state === "closed" ? (current.closedAt ?? now) : null,
      },
      now,
    );
    IssuesSql.touchIssuesWith(sql, { milestone: current.number }, now);
    emit(
      access,
      acting,
      state !== current.state
        ? state === "closed"
          ? "issues.milestone_closed"
          : "issues.milestone_opened"
        : "issues.milestone_edited",
      milestoneSubject(current.number),
      {
        title,
        // GitHub's: each field the edit changed, with what it was.
        changes: {
          ...(title === current.title
            ? {}
            : { title: { from: current.title } }),
          ...(save.description === undefined ||
          save.description === current.description
            ? {}
            : { description: { from: current.description } }),
          ...(save.dueOn === undefined || save.dueOn === current.dueOn
            ? {}
            : {
                due_on: {
                  from:
                    current.dueOn === null
                      ? null
                      : new Date(current.dueOn).toISOString(),
                },
              }),
        },
      },
      now,
    );
    return (
      IssuesSql.selectMilestone(sql, entity.repoId, current.number) ??
      notFound("milestone " + String(current.number) + " not found")
    );
  });
}

/** DELETE /milestones/:n. Triage. A tombstone: issues keep its number, hidden, until purged. */
function deleteMilestone(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  now: number,
): void {
  if (!atLeast(acting, "triage")) forbidden("milestones need triage access");
  const { context } = access;
  context.storage.transactionSync(() => {
    const m =
      IssuesSql.selectMilestone(context.sql, context.entity.repoId, number) ??
      notFound("milestone " + String(number) + " not found");
    keep(
      access,
      acting,
      "milestone/" + String(number),
      {
        title: m.title,
        description: m.description,
        dueOn: m.dueOn,
        state: m.state,
        closedAt: m.closedAt,
      },
      "delete",
      now,
    );
    IssuesSql.markMilestoneDeleted(context.sql, number, now);
    IssuesSql.touchIssuesWith(context.sql, { milestone: number }, now);
    emit(
      access,
      acting,
      "issues.milestone_deleted",
      milestoneSubject(number),
      { title: m.title },
      now,
    );
  });
}

// ---- undo ----

/** A version's prior value, parsed; refuses a version that isn't there (or swept). */
function priorOf(access: Repo.ContextAccess, restore: Issues.Restore): unknown {
  const version = readVersion(
    access.context.sql,
    IssuesSql.VERSIONS_TABLE,
    restore.thingId,
    restore.version,
  );
  if (version === undefined)
    notFound(restore.thingId + " has no version " + String(restore.version));
  const prior: unknown = JSON.parse(version.prior);
  return prior;
}

function numbers(v: unknown): number[] {
  return Array.isArray(v)
    ? v.filter((x): x is number => typeof x === "number")
    : [];
}

function text(v: unknown, field: string): string {
  if (typeof v === "string") return v;
  const f = fieldOf(v, field);
  if (typeof f === "string") return f;
  return invalid("version holds no " + field);
}

/** A field of a version's parsed JSON, or undefined. */
function fieldOf(v: unknown, name: string): unknown {
  if (typeof v !== "object" || v === null || !Object.hasOwn(v, name))
    return undefined;
  const f: unknown = Reflect.get(v, name);
  return f;
}

/**
 * Whether `acting` may read `thingId`'s history (GET …/versions): who may make the change, as
 * restoreVersion asks. A history holds what someone replaced or deleted (a comment that leaked a
 * secret and was edited away), so reading the thing isn't enough. The route answers 404 when not,
 * the same as a missing thing.
 */
function mayReadHistory(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  thingId: string,
): boolean {
  const { sql } = access.context;
  const [kind, idText, part] = thingId.split("/");
  const id = Number(idText);
  if (!Number.isSafeInteger(id) || id < 1) return false;
  const triage = atLeast(acting, "triage");
  if (kind === "issue") {
    const row = IssuesSql.selectRow(sql, id);
    if (row === undefined) return false;
    const authored = part === "title" || part === "body" || part === "state";
    return triage || (authored && isAuthor(acting, row.authorId));
  }
  if (kind === "comment") {
    const row = IssuesSql.selectCommentRow(sql, id);
    return row !== undefined && (triage || isAuthor(acting, row.authorId));
  }
  return (kind === "label" || kind === "milestone") && triage;
}

/**
 * POST …/versions/:v/restore: bring a prior version back as the current value, through the same
 * rules as the change it undoes (so who may restore is who may make the change). The restore is a
 * new version itself ("restore v<N>"); history is never rewritten.
 */
function restoreVersion(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  restore: Issues.Restore,
  now: number,
): void {
  const { context } = access;
  const { sql, entity } = context;
  const parts = restore.thingId.split("/");
  const kind = parts[0];
  const id = Number(parts[1]);
  const part = parts[2];
  if (!Number.isSafeInteger(id) || id < 1)
    notFound("no such thing " + restore.thingId);
  const reason = "restore v" + String(restore.version);
  context.storage.transactionSync(() => {
    const prior = priorOf(access, restore);
    if (kind === "issue") {
      const row = mustIssueRow(access, id);
      const triage = atLeast(acting, "triage");
      const own = isAuthor(acting, row.authorId);
      if (part === "title" || part === "body" || part === "state") {
        if (!triage && !own)
          forbidden(
            "only the author or someone with triage access can edit this",
          );
      } else if (!triage) forbidden("this needs triage access");
      if (part === "title" || part === "body") {
        const value = text(prior, part);
        keep(
          access,
          acting,
          restore.thingId,
          part === "title" ? row.title : row.body,
          reason,
          now,
        );
        IssuesSql.update(sql, {
          number: id,
          ...(part === "title" ? { title: value } : { body: value }),
          updatedAt: now,
        });
      } else if (part === "labels") {
        const want = numbers(prior).flatMap((labelId) => {
          const l = IssuesSql.selectLabelRow(sql, labelId);
          return l === undefined || l.deletedAt !== null
            ? []
            : [IssuesSql.fromLabelRow(entity.repoId, l)];
        });
        setLabels(access, acting, row, want, now);
      } else if (part === "assignees")
        setAssignees(access, acting, row, numbers(prior), now);
      else if (part === "milestone")
        setMilestone(
          access,
          acting,
          row,
          typeof prior === "number" ? prior : null,
          now,
        );
      else if (part === "state") {
        const state = fieldOf(prior, "state") === "closed" ? "closed" : "open";
        const reasonValue = fieldOf(prior, "stateReason");
        setState(
          access,
          acting,
          row,
          {
            state,
            stateReason:
              typeof reasonValue === "string"
                ? ((
                    [
                      "completed",
                      "not_planned",
                      "reopened",
                      "duplicate",
                    ] as const
                  ).find((r) => r === reasonValue) ?? null)
                : null,
          },
          now,
        );
      } else if (part === "lock") {
        const locked = fieldOf(prior, "locked") === true;
        keep(
          access,
          acting,
          restore.thingId,
          { locked: row.locked !== 0, lockReason: row.lockReason },
          reason,
          now,
        );
        const lr = fieldOf(prior, "lockReason");
        IssuesSql.update(sql, {
          number: id,
          locked,
          lockReason:
            typeof lr === "string"
              ? ((
                  ["off-topic", "too heated", "resolved", "spam"] as const
                ).find((r) => r === lr) ?? null)
              : null,
          updatedAt: now,
        });
      } else notFound("no such thing " + restore.thingId);
      IssuesSql.insertEvent(
        sql,
        id,
        acting.actor,
        { event: "restored", thing: restore.thingId, version: restore.version },
        now,
      );
      emit(
        access,
        acting,
        "issues.restored",
        issueSubject(id),
        { thing: restore.thingId, version: restore.version },
        now,
      );
      return;
    }
    if (kind === "comment") {
      const row =
        IssuesSql.selectCommentRow(sql, id) ??
        notFound("comment " + String(id) + " not found");
      if (!isAuthor(acting, row.authorId) && !atLeast(acting, "triage"))
        forbidden("only the comment's author or someone with triage access");
      const body = text(prior, "body");
      keep(access, acting, restore.thingId, row.body, reason, now);
      if (row.deletedAt !== null)
        IssuesSql.markCommentDeleted(sql, id, null, null);
      IssuesSql.updateCommentBody(sql, id, body, now);
      IssuesSql.update(sql, {
        number: row.number,
        ...(row.deletedAt !== null ? { commentsDelta: 1 } : {}),
        updatedAt: now,
      });
      emit(
        access,
        acting,
        "issues.comment_restored",
        { kind: "issue-comment", id: String(id) },
        { issue: row.number, version: restore.version },
        now,
      );
      return;
    }
    if (!atLeast(acting, "triage")) forbidden("this needs triage access");
    if (kind === "label") {
      const row =
        IssuesSql.selectLabelRow(sql, id) ??
        notFound("label " + String(id) + " not found");
      const name = text(prior, "name");
      const taken = IssuesSql.selectLabelByName(sql, entity.repoId, name);
      if (taken !== undefined && taken.labelId !== id)
        conflict("a label named " + name + " exists; rename it first");
      keep(
        access,
        acting,
        restore.thingId,
        { name: row.name, color: row.color, description: row.description },
        reason,
        now,
      );
      const description = fieldOf(prior, "description");
      IssuesSql.updateLabel(sql, entity.repoId, {
        repoId: entity.repoId,
        labelId: id,
        name,
        color: text(prior, "color"),
        description: typeof description === "string" ? description : null,
      });
      if (row.deletedAt !== null) IssuesSql.markLabelDeleted(sql, id, null);
      IssuesSql.touchIssuesWith(sql, { labelId: id }, now);
      emit(
        access,
        acting,
        "issues.label_restored",
        labelSubject(id),
        { name, version: restore.version },
        now,
      );
      return;
    }
    if (kind === "milestone") {
      const row =
        IssuesSql.selectMilestoneRow(sql, id) ??
        notFound("milestone " + String(id) + " not found");
      const title = text(prior, "title");
      const taken = IssuesSql.selectMilestoneByTitle(sql, entity.repoId, title);
      if (taken !== undefined && taken.number !== id)
        conflict("a milestone titled " + title + " exists; rename it first");
      keep(
        access,
        acting,
        restore.thingId,
        {
          title: row.title,
          description: row.description,
          dueOn: row.dueOn,
          state: row.state,
          closedAt: row.closedAt,
        },
        reason,
        now,
      );
      const description = fieldOf(prior, "description");
      const dueOn = fieldOf(prior, "dueOn");
      const closedAt = fieldOf(prior, "closedAt");
      IssuesSql.updateMilestone(
        sql,
        {
          repoId: entity.repoId,
          number: id,
          title,
          description: typeof description === "string" ? description : null,
          dueOn: typeof dueOn === "number" ? dueOn : null,
          state: fieldOf(prior, "state") === "closed" ? "closed" : "open",
          closedAt: typeof closedAt === "number" ? closedAt : null,
        },
        now,
      );
      if (row.deletedAt !== null) IssuesSql.markMilestoneDeleted(sql, id, null);
      IssuesSql.touchIssuesWith(sql, { milestone: id }, now);
      emit(
        access,
        acting,
        "issues.milestone_restored",
        milestoneSubject(id),
        { title, version: restore.version },
        now,
      );
      return;
    }
    notFound("no such thing " + restore.thingId);
  });
}

/** What one sweep step did: the bytes it freed (off the payer's usage), and when it runs next. */
interface SweepStep {
  readonly bytes: number;
  readonly next: number | null;
}

/**
 * issues/sweep's work: one bounded step of retention, in one transaction. It purges a page of the
 * tombstones and a page of the versions past the restore window, then sets the sweep's mark to when
 * it's next due (now, if a page was full) and enqueues itself for then, or clears the mark.
 */
function sweep(access: Repo.ContextAccess, now: number): SweepStep {
  const { context } = access;
  const before = now - RESTORE_WINDOW_MS;
  return context.storage.transactionSync(() => {
    const comments = IssuesSql.purgeComments(context.sql, before, SWEEP_PAGE);
    const labels = IssuesSql.purgeLabels(context.sql, before, SWEEP_PAGE);
    const milestones = IssuesSql.purgeMilestones(
      context.sql,
      before,
      SWEEP_PAGE,
    );
    const tombstones = comments || labels || milestones;
    const swept = sweepVersions(context.sql, IssuesSql.VERSIONS_TABLE, now, {
      page: SWEEP_PAGE,
    });
    const next =
      tombstones || swept.more
        ? now
        : IssuesSql.selectNextSweepDue(context.sql);
    IssuesSql.setSweepDue(context.sql, next);
    if (next !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "issues/sweep" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: next },
      );
    StoredSql.addStoredBytes(context.sql, -swept.bytes);
    return { bytes: swept.bytes, next };
  });
}

// ---- the page read ----

/** How many labels and milestones a page's pickers carry; `q` on the list routes narrows past it. */
const PICKER_LIMIT = 100;

const ALLOWED: Issues.Allowance = { allowed: true, reason: null, hint: null };

function refused(reason: string, hint: string | null): Issues.Allowance {
  return { allowed: false, reason, hint };
}

/**
 * What `acting` may do on issue `row`, and why not: the same rules the ops enforce, asked ahead so
 * the page can disable a control and say why. null is an anonymous caller.
 */
function viewerOf(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  row: IssuesSql.IssueRow,
): Issues.Viewer {
  if (acting === null) {
    const signIn = refused("You're not signed in.", "Sign in to take part.");
    return {
      account: null,
      role: null,
      can: {
        comment: signIn,
        edit: signIn,
        close: signIn,
        triage: signIn,
        lock: signIn,
        react: signIn,
      },
      reactions: [],
      subscription: null,
    };
  }
  const triage = atLeast(acting, "triage");
  const own = isAuthor(acting, row.authorId);
  const locked =
    row.locked !== 0 && !atLeast(acting, "write")
      ? refused(
          "This conversation is locked to collaborators.",
          row.lockReason === null
            ? null
            : "It was locked as " + row.lockReason + ".",
        )
      : ALLOWED;
  const needsTriage = refused(
    "This needs triage access to the repository.",
    "Ask a maintainer for triage access.",
  );
  const ownOrTriage =
    own || triage
      ? ALLOWED
      : refused(
          "Only the author or someone with triage access can do this.",
          null,
        );
  return {
    account: acting.actor.accountId,
    role: acting.role,
    can: {
      comment: locked,
      edit: ownOrTriage,
      close: ownOrTriage,
      triage: triage ? ALLOWED : needsTriage,
      lock: triage ? ALLOWED : needsTriage,
      react: locked,
    },
    reactions: IssuesSql.selectOwnReactions(
      access.context.sql,
      "issue",
      row.number,
      acting.actor.accountId,
    ),
    subscription:
      IssuesSql.selectSubscription(
        access.context.sql,
        row.number,
        acting.actor.accountId,
      ) ?? null,
  };
}

/**
 * `items` for a caller whose token or grant doesn't read `withheld` here (can()'s answer): an issue
 * or pull request of that kind that mentioned this one keeps its number, which the caller can count
 * to anyway, and nothing of what it says or how it stands. One in another repository is the front's
 * to judge.
 */
function withhold(
  access: Repo.ContextAccess,
  withheld: CanAnswer["withheld"],
  items: readonly Issues.EventVal[],
): Issues.EventVal[] {
  const here = access.context.entity.repoId;
  return items.map((e) => {
    const { source } = e;
    if (
      source === null ||
      source.repoId !== here ||
      source.isPull === null ||
      !withheld.includes(source.isPull ? "pulls" : "issues")
    )
      return e;
    return {
      ...e,
      source: {
        repoId: here,
        number: source.number,
        title: null,
        isPull: null,
        state: null,
        draft: null,
        mergedAt: null,
        closedAt: null,
        sentence: null,
      },
    };
  });
}

/** withhold(), over a timeline's items. */
function withholdItems(
  access: Repo.ContextAccess,
  withheld: CanAnswer["withheld"],
  items: readonly Issues.TimelineItem[],
): Issues.TimelineItem[] {
  return items.map((item) =>
    item.kind === "event"
      ? {
          kind: "event",
          event: withhold(access, withheld, [item.event])[0] ?? item.event,
        }
      : item,
  );
}

/** withhold(), over the timeline window of an issue's or a pull request's page. */
function withholdPage<T extends { readonly timeline: Issues.TimelineWindow }>(
  access: Repo.ContextAccess,
  withheld: CanAnswer["withheld"],
  page: T,
): T {
  const keep = (items: readonly Issues.TimelineItem[]) =>
    withholdItems(access, withheld, items);
  const { head, middle, tail } = page.timeline;
  return {
    ...page,
    timeline: {
      ...page.timeline,
      head: keep(head),
      middle: middle === null ? null : { ...middle, items: keep(middle.items) },
      tail: keep(tail),
    },
  };
}

/** The window's slice a page asks for: after a cursor, at an offset (the older form), or none. */
function sliceOf(params: Issues.PageParams): IssuesSql.SliceFrom | undefined {
  const after =
    params.timelineAfter === undefined
      ? undefined
      : Issues.parseTimelineCursor(params.timelineAfter);
  if (after !== undefined) return { after };
  return params.timelineFrom === undefined
    ? undefined
    : { offset: params.timelineFrom };
}

/**
 * GET /issues/:n/page: the issue, what the caller may do, the timeline window and the pickers, in
 * one read. A pull's issue part reads the same; the pull page adds its own.
 */
function readIssuePage(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  params: Issues.PageParams,
): Issues.PageRead {
  const { context } = access;
  const sql = context.sql;
  const repoId = context.entity.repoId;
  const row = mustIssueRow(access, number);
  const issue = mustIssue(access, number);
  const timeline = IssuesSql.selectTimelineWindow(
    sql,
    repoId,
    number,
    sliceOf(params),
  );
  const comments = [
    ...timeline.head,
    ...(timeline.middle?.items ?? []),
    ...timeline.tail,
  ].flatMap((t) => (t.kind === "comment" ? [t.comment.commentId] : []));
  return {
    issue,
    viewer: {
      ...viewerOf(access, acting, row),
      reacted:
        acting === null
          ? []
          : IssuesSql.selectReacted(
              sql,
              "issue-comment",
              comments,
              acting.actor.accountId,
            ),
    },
    timeline,
    labels: IssuesSql.selectLabelPicker(sql, repoId, "", PICKER_LIMIT),
    milestones: IssuesSql.selectMilestonePicker(
      sql,
      repoId,
      "",
      "open",
      PICKER_LIMIT,
    ),
    types: IssuesSql.selectHeldTypes(sql),
    dependencies: IssuesSql.selectDependencies(sql, repoId, number),
  };
}

/** GET /issues/:n/lists: the label and open-milestone pickers whose names hold `q`, and the picks. */
function readLists(
  access: Repo.ContextAccess,
  number: number,
  q: string,
  limit: number,
): Issues.Lists {
  const { sql, entity } = access.context;
  const issue = mustIssue(access, number);
  return {
    labels: IssuesSql.selectLabelPicker(sql, entity.repoId, q, limit),
    milestones: IssuesSql.selectMilestonePicker(
      sql,
      entity.repoId,
      q,
      "open",
      limit,
    ),
    picked: {
      labels: issue.labels.map((l) => l.name),
      milestone: issue.milestone?.number ?? null,
      assignees: issue.assignees,
    },
  };
}

export type {
  BoardPlace,
  SweepStep,
  IssueOpen as Open,
  IssueEdit as Edit,
  CommentPost,
  CommentEdit,
  ReactionChange,
  StateChange,
};
export {
  keep,
  happened,
  setAssignees,
  placeOnBoard,
  checkOpen,
  openIssue,
  editIssue,
  promoteItem,
  applyIssueEdit,
  mustBeAsRead,
  checkTitle,
  checkBody,
  emit,
  atLeast,
  labelIssue,
  assignIssue,
  lockIssue,
  setState,
  commentOn,
  editComment,
  deleteComment,
  react,
  unreact,
  saveLabel,
  deleteLabel,
  saveMilestone,
  deleteMilestone,
  restoreVersion,
  sweep,
  viewerOf,
  readIssuePage,
  withhold,
  withholdItems,
  withholdPage,
  readLists,
  mayReadHistory,
  mustIssue,
  notFound,
  PICKER_LIMIT,
};
