// The issues aspect's tables (migrations/issues). Only this module writes them. Every cursor is
// read (`.one()` / `.toArray()`), so no RETURNING is left unread to break the next transaction.
// Tables hold no repo_id: the Domain is the repository, so reads fill `repoId` from the caller.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { errorText } from "@githost/lib/http-error";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import migration0001 from "../../migrations/issues/0001-issues.sql";
import migration0002 from "../../migrations/issues/0002-sweep.sql";
import migration0003 from "../../migrations/issues/0003-reactions-order.sql";
import migration0004 from "../../migrations/issues/0004-timeline-order.sql";
import migration0005 from "../../migrations/issues/0005-reach.sql";
import migration0006 from "../../migrations/issues/0006-closing.sql";
import migration0007 from "../../migrations/issues/0007-open-pulls.sql";
import migration0008 from "../../migrations/issues/0008-cross-references.sql";
import migration0009 from "../../migrations/issues/0009-commit-references.sql";
import migration0010 from "../../migrations/issues/0010-decision-notes.sql";
import migration0011 from "../../migrations/issues/0011-board.sql";
import migration0012 from "../../migrations/issues/0012-assigned-by.sql";
import migration0013 from "../../migrations/issues/0013-sub-issues.sql";
import migration0014 from "../../migrations/issues/0014-subscriptions.sql";
import migration0015 from "../../migrations/issues/0015-issue-types.sql";
import migration0016 from "../../migrations/issues/0016-mention-heard.sql";
import migration0017 from "../../migrations/issues/0017-imports.sql";
import migration0018 from "../../migrations/issues/0018-mention-told.sql";
import migration0019 from "../../migrations/issues/0019-import-walk.sql";
import migration0020 from "../../migrations/issues/0020-import-tip.sql";
import migration0021 from "../../migrations/issues/0021-mention-words.sql";
import migration0022 from "../../migrations/issues/0022-xref-source.sql";
import migration0023 from "../../migrations/issues/0023-state-counts.sql";
import migration0024 from "../../migrations/issues/0024-reaction-counts.sql";
import counts0001 from "../../migrations/issue-counts/0001-counts.sql";
import files0001 from "../../migrations/issue-files/0001-files.sql";
import via0001 from "../../migrations/issue-via/0001-via.sql";
import dependencies0001 from "../../migrations/issue-dependencies/0001-dependencies.sql";
import dependencies0002 from "../../migrations/issue-dependencies/0002-dependencies-order.sql";
import links0001 from "../../migrations/issue-links/0001-elsewhere.sql";
import links0002 from "../../migrations/issue-links/0002-dependencies.sql";
import type * as Repo from "../repo/repo.ts";
import * as Issues from "./issues.ts";
import * as IssuesReach from "./issues-reach.ts";
import * as IssuesRefs from "./issues-refs.ts";

const issuesMigrations: readonly Migration[] = [
  { aspect: "issues", version: 1, name: "issues", sql: migration0001 },
  { aspect: "issues", version: 2, name: "sweep", sql: migration0002 },
  {
    aspect: "issues",
    version: 3,
    name: "reactions-order",
    sql: migration0003,
  },
  {
    aspect: "issues",
    version: 4,
    name: "timeline-order",
    sql: migration0004,
  },
  { aspect: "issues", version: 5, name: "reach", sql: migration0005 },
  { aspect: "issues", version: 6, name: "closing", sql: migration0006 },
  { aspect: "issues", version: 7, name: "open-pulls", sql: migration0007 },
  {
    aspect: "issues",
    version: 8,
    name: "cross-references",
    sql: migration0008,
  },
  {
    aspect: "issues",
    version: 9,
    name: "commit-references",
    sql: migration0009,
  },
  {
    aspect: "issues",
    version: 10,
    name: "decision-notes",
    sql: migration0010,
  },
  { aspect: "issues", version: 11, name: "board", sql: migration0011 },
  { aspect: "issues", version: 12, name: "assigned-by", sql: migration0012 },
  { aspect: "issues", version: 13, name: "sub-issues", sql: migration0013 },
  { aspect: "issues", version: 14, name: "subscriptions", sql: migration0014 },
  { aspect: "issues", version: 15, name: "issue-types", sql: migration0015 },
  { aspect: "issues", version: 16, name: "mention-heard", sql: migration0016 },
  { aspect: "issues", version: 17, name: "imports", sql: migration0017 },
  { aspect: "issues", version: 18, name: "mention-told", sql: migration0018 },
  { aspect: "issues", version: 19, name: "import-walk", sql: migration0019 },
  { aspect: "issues", version: 20, name: "import-tip", sql: migration0020 },
  { aspect: "issues", version: 21, name: "mention-words", sql: migration0021 },
  { aspect: "issues", version: 22, name: "xref-source", sql: migration0022 },
  { aspect: "issues", version: 23, name: "state-counts", sql: migration0023 },
  {
    aspect: "issues",
    version: 24,
    name: "reaction-counts",
    sql: migration0024,
  },
  // Columns of the tables above: each an aspect of its own, after the tables it adds to.
  { aspect: "issue-counts", version: 1, name: "counts", sql: counts0001 },
  { aspect: "issue-via", version: 1, name: "via", sql: via0001 },
  { aspect: "issue-files", version: 1, name: "files", sql: files0001 },
  {
    aspect: "issue-dependencies",
    version: 1,
    name: "dependencies",
    sql: dependencies0001,
  },
  {
    aspect: "issue-dependencies",
    version: 2,
    name: "dependencies-order",
    sql: dependencies0002,
  },
  { aspect: "issue-links", version: 1, name: "elsewhere", sql: links0001 },
  { aspect: "issue-links", version: 2, name: "dependencies", sql: links0002 },
];

/** The aspect's versions table (@githost/lib/versions). */
const VERSIONS_TABLE = "issues_versions";

// ---- rows ----

type IssueRow = {
  readonly number: number;
  readonly isPull: number;
  readonly title: string;
  readonly body: string;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorVia: string | null;
  readonly authorViaApp: number | null;
  readonly authorRelation: string;
  readonly state: string;
  readonly stateReason: string | null;
  readonly locked: number;
  readonly lockReason: string | null;
  readonly milestone: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly closedById: number | null;
  readonly closedByOwnerId: number | null;
  readonly mergedAt: number | null;
  readonly version: number;
  readonly comments: number;
  /** Its column on the repository's board, where it was moved (migration 11); null for none. */
  readonly boardState: string | null;
  readonly boardRank: string | null;
  /** Its parent's number (migration 13); null for none. */
  readonly parent: number | null;
  /** Its parent in another repository, `[repoId, number]` as JSON (migrations/issue-links); null for none. */
  readonly parentElsewhere: string | null;
  /** Its sub-issues, and those of them closed. */
  readonly subTotal: number;
  readonly subClosed: number;
  /** Its dependencies, open and all (migrations/issue-dependencies). */
  readonly blockedByOpen: number;
  readonly blockedByTotal: number;
  readonly blockingOpen: number;
  readonly blockingTotal: number;
  /** Its type's id (migration 15); null for none. */
  readonly typeId: number | null;
  /** Where it was imported from, as JSON (migration 17); null for an issue not imported. */
  readonly imported: string | null;
  /** An issue file's row (migration 22): its blob as last read, and the file's own facts as JSON (Issues.File); null for any other issue. */
  readonly fileOid: string | null;
  readonly file: string | null;
};

const ISSUE_COLUMNS =
  "i.number, i.is_pull AS isPull, i.title, i.body, i.author_id AS authorId, " +
  "i.author_owner_id AS authorOwnerId, i.author_via AS authorVia, i.author_via_app AS authorViaApp, i.author_relation AS authorRelation, i.state, " +
  "i.state_reason AS stateReason, i.locked, i.lock_reason AS lockReason, i.milestone, " +
  "i.created_at AS createdAt, i.updated_at AS updatedAt, i.closed_at AS closedAt, " +
  "i.closed_by_id AS closedById, i.closed_by_owner_id AS closedByOwnerId, " +
  "i.merged_at AS mergedAt, i.version, i.board_state AS boardState, i.board_rank AS boardRank, " +
  // Kept on the row (migrations/issues/0024-counts.sql): a read counts nothing.
  "i.comments, i.parent, i.sub_total AS subTotal, i.sub_closed AS subClosed, " +
  "i.blocked_by_open AS blockedByOpen, i.blocked_by_total AS blockedByTotal, " +
  "i.blocking_open AS blockingOpen, i.blocking_total AS blockingTotal, " +
  "i.type_id AS typeId, i.file_oid AS fileOid, i.file, " +
  // A parent in another repository (migrations/issue-links): one seek on its key.
  "(SELECT json_array(e.repo_id, e.parent) FROM issue_parents_elsewhere e WHERE e.number = i.number) AS parentElsewhere, " +
  "(SELECT json_object('path', m.path, 'sha', c.sha, 'identity', c.source, 'credit', c.credit, 'mappedIn', c.mapped_in) " +
  "FROM issue_import_credits c JOIN issue_imports m ON m.number = c.number WHERE c.part = 'issue/' || i.number) AS imported";

type LabelRow = {
  readonly labelId: number;
  readonly name: string;
  readonly color: string;
  readonly description: string | null;
  readonly isDefault: number;
  readonly deletedAt: number | null;
};

const LABEL_COLUMNS =
  "l.label_id AS labelId, l.name, l.color, l.description, l.is_default AS isDefault, l.deleted_at AS deletedAt";

type MilestoneRow = {
  readonly number: number;
  readonly title: string;
  readonly description: string | null;
  readonly state: string;
  readonly dueOn: number | null;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly deletedAt: number | null;
  readonly openIssues: number;
  readonly closedIssues: number;
};

const MILESTONE_COLUMNS =
  "m.number, m.title, m.description, m.state, m.due_on AS dueOn, m.creator_id AS creatorId, " +
  "m.creator_owner_id AS creatorOwnerId, m.created_at AS createdAt, m.updated_at AS updatedAt, " +
  "m.closed_at AS closedAt, m.deleted_at AS deletedAt, " +
  "(SELECT COUNT(*) FROM issues i WHERE i.milestone = m.number AND i.state = 'open') AS openIssues, " +
  "(SELECT COUNT(*) FROM issues i WHERE i.milestone = m.number AND i.state = 'closed') AS closedIssues";

type CommentRow = {
  readonly commentId: number;
  readonly number: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorVia: string | null;
  readonly authorViaApp: number | null;
  readonly authorRelation: string;
  readonly body: string;
  readonly createdAt: number;
  readonly updatedAt: number | null;
  readonly deletedAt: number | null;
  readonly version: number;
  readonly reach: string | null;
  readonly imported: string | null;
};

const COMMENT_COLUMNS =
  "comment_id AS commentId, number, author_id AS authorId, author_owner_id AS authorOwnerId, " +
  "author_via AS authorVia, author_via_app AS authorViaApp, author_relation AS authorRelation, body, created_at AS createdAt, updated_at AS updatedAt, " +
  "deleted_at AS deletedAt, version, reach, " +
  "(SELECT json_object('sha', c.sha, 'identity', c.source, 'credit', c.credit, 'mappedIn', c.mapped_in) " +
  "FROM issue_import_credits c WHERE c.part = 'comment/' || comment_id) AS imported";

const EVENT_COLUMNS =
  "event_id AS eventId, number, actor_id AS actorId, actor_owner_id AS actorOwnerId, " +
  "actor_via AS actorVia, actor_via_app AS actorViaApp, at, data";

type EventRow = {
  readonly eventId: number;
  readonly number: number;
  readonly actorId: number | null;
  readonly actorOwnerId: number | null;
  readonly actorVia: string | null;
  readonly actorViaApp: number | null;
  readonly at: number;
  readonly data: string;
};

// ---- conversions ----

const STATES: readonly Issues.State[] = ["open", "closed"];
const STATE_REASONS: readonly Issues.StateReason[] = [
  "completed",
  "not_planned",
  "reopened",
  "duplicate",
];
const LOCK_REASONS: readonly Issues.LockReason[] = [
  "off-topic",
  "too heated",
  "resolved",
  "spam",
];
const RELATIONS: readonly Issues.AuthorRelation[] = [
  "owner",
  "member",
  "collaborator",
  "contributor",
  "first-time",
  "none",
];

/** `v` if it's one of `values`, else `fallback`: a stored string read back into its union. */
function oneOf<T extends string>(
  values: readonly T[],
  v: string | null,
  fallback: T,
): T {
  return values.find((x) => x === v) ?? fallback;
}

function orNull<T extends string>(
  values: readonly T[],
  v: string | null,
): T | null {
  return values.find((x) => x === v) ?? null;
}

function actorOf(
  id: number,
  ownerId: number | null,
  via: string | null = null,
  viaApp: number | null = null,
): Repo.Actor {
  return via === null || viaApp === null
    ? { accountId: id, ownerId }
    : { accountId: id, ownerId, via, viaApp };
}

function noReactions(): Issues.ReactionCounts {
  return {
    total: 0,
    counts: {
      "+1": 0,
      "-1": 0,
      laugh: 0,
      confused: 0,
      heart: 0,
      hooray: 0,
      rocket: 0,
      eyes: 0,
    },
  };
}

function fromLabelRow(repoId: number, row: LabelRow): Issues.LabelVal {
  return {
    repoId,
    labelId: row.labelId,
    name: row.name,
    color: row.color,
    description: row.description,
    isDefault: row.isDefault !== 0,
  };
}

function fromMilestoneRow(
  repoId: number,
  row: MilestoneRow,
): Issues.MilestoneVal {
  return {
    repoId,
    number: row.number,
    title: row.title,
    description: row.description,
    dueOn: row.dueOn,
    state: oneOf(STATES, row.state, "open"),
    creator: actorOf(row.creatorId, row.creatorOwnerId),
    openIssues: row.openIssues,
    closedIssues: row.closedIssues,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: row.closedAt,
  };
}

function fromCommentRow(
  repoId: number,
  row: CommentRow,
  reactions: Issues.ReactionCounts,
): Issues.CommentVal {
  return {
    repoId,
    commentId: row.commentId,
    issue: row.number,
    author: actorOf(
      row.authorId,
      row.authorOwnerId,
      row.authorVia,
      row.authorViaApp,
    ),
    authorRelation: oneOf(RELATIONS, row.authorRelation, "none"),
    body: row.body,
    reactions,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: String(row.version),
    ...reachField(row.reach),
    ...importedField(row.imported),
  };
}

const CREDITS = ["push", "mapped", "placeholder", "ghost"] as const;

/** An imported issue's or comment's `importedFrom`, from the column's JSON: present only when imported. */
function importedField(stored: string | null): {
  readonly importedFrom?: Issues.ImportedFrom;
} {
  if (stored === null) return {};
  const j: unknown = JSON.parse(stored);
  if (typeof j !== "object" || j === null) return {};
  const fields = new Map<string, unknown>(Object.entries(j));
  const text = (k: string): string | null => {
    const v = fields.get(k);
    return typeof v === "string" ? v : null;
  };
  const path = text("path");
  return {
    importedFrom: {
      ...(path === null ? {} : { path }),
      sha: text("sha"),
      identity: text("identity") ?? "",
      credit: oneOf(CREDITS, text("credit") ?? "", "ghost"),
      mappedIn: text("mappedIn"),
    },
  };
}

/** A comment's `reach`: present only when it asked an agent to look now. */
function reachField(stored: string | null): {
  readonly reach?: readonly Issues.ReachMark[];
} {
  const reach = IssuesReach.marksOf(stored);
  return reach.length > 0 ? { reach } : {};
}

/** A stored event, with a cross-reference's source read beside it. */
function fromEventRow(
  sql: SqlStorage,
  repoId: number,
  row: EventRow,
): Issues.EventVal {
  const data = eventData(row.data);
  return {
    eventId: row.eventId,
    issue: row.number,
    actor:
      row.actorId === null
        ? null
        : actorOf(row.actorId, row.actorOwnerId, row.actorVia, row.actorViaApp),
    at: row.at,
    data,
    source:
      data.event === "cross-referenced"
        ? selectSource(sql, repoId, row.number, data)
        : null,
  };
}

/**
 * A cross-reference's source: read here when it's in this repository, else as it was when it
 * mentioned this one. `draft` is the pulls aspect's, which fills it (PullsOps.withDrafts); this
 * aspect leaves it null.
 */
function selectSource(
  sql: SqlStorage,
  repoId: number,
  /** The issue or pull request it named. */
  target: number,
  data: Extract<Issues.EventData, { event: "cross-referenced" }>,
): Issues.Source {
  const { sourceRepoId, sourceNumber: number } = data;
  if (sourceRepoId !== repoId)
    return {
      repoId: sourceRepoId,
      number,
      title: data.sourceTitle ?? null,
      isPull: data.sourceIsPull ?? null,
      state: null,
      draft: null,
      mergedAt: null,
      closedAt: null,
      sentence: null,
    };
  const [row] = sql
    .exec<{
      title: string;
      isPull: number;
      state: string;
      mergedAt: number | null;
      closedAt: number | null;
    }>(
      "SELECT title, is_pull AS isPull, state, merged_at AS mergedAt, closed_at AS closedAt FROM issues WHERE number = ?",
      number,
    )
    .toArray();
  const sentence = sentenceFrom(
    sql,
    target,
    number,
    data.sourceComment ?? null,
  );
  return {
    repoId: sourceRepoId,
    number,
    title: row?.title ?? null,
    isPull: row === undefined ? null : row.isPull !== 0,
    state: row === undefined ? null : oneOf(STATES, row.state, "open"),
    draft: null,
    mergedAt: row?.mergedAt ?? null,
    closedAt: row?.closedAt ?? null,
    sentence: sentence === "" ? null : sentence,
  };
}

/** How many of a source's comments are searched for one that names an issue its first text no longer does. */
const NAMING_COMMENTS = 100;

/**
 * The words by which issue or pull request `source` here names `target`, as they stand: in the text
 * that first did (comment `commentId`, or null for its body), else, since a source is recorded once
 * however many of its texts name the target, in its body or the first of its first NAMING_COMMENTS
 * comments that does. Empty when none of those names it.
 */
function sentenceFrom(
  sql: SqlStorage,
  target: number,
  source: number,
  commentId: number | null,
): string {
  const naming = (query: string, ...args: (number | string)[]) => {
    for (const { body } of sql.exec<{ body: string }>(query, ...args)) {
      const sentence = IssuesRefs.sentenceNaming(body, target);
      if (sentence !== undefined) return sentence;
    }
    return undefined;
  };
  return (
    (commentId === null
      ? undefined
      : naming(
          "SELECT body FROM issue_comments WHERE comment_id = ? AND deleted_at IS NULL",
          commentId,
        )) ??
    naming("SELECT body FROM issues WHERE number = ?", source) ??
    naming(
      "SELECT body FROM (SELECT body FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "ORDER BY comment_id LIMIT ?) WHERE body || ' ' GLOB '*#' || ? || '[^0-9]*'",
      source,
      NAMING_COMMENTS,
      String(target),
    ) ??
    ""
  );
}

function eventData(data: string): Issues.EventData {
  const parsed: unknown = JSON.parse(data);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "event" in parsed &&
    typeof parsed.event === "string"
  )
    return parsed as Issues.EventData;
  throw new Error("issue_events row without an event: " + data);
}

// ---- numbers ----

/** The next number in the repository's one sequence, given to `kind`. */
function allocateNumber(
  sql: SqlStorage,
  kind: Issues.NumberKind,
  path: string | null,
  now: number,
): number {
  return sql
    .exec<{ number: number }>(
      "INSERT INTO issue_numbers (kind, path, at) VALUES (?, ?, ?) RETURNING number",
      kind,
      path,
      now,
    )
    .one().number;
}

/** The number an issue file holds, if any. */
function selectFileNumber(sql: SqlStorage, path: string): number | undefined {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM issue_numbers WHERE kind = 'file' AND path = ?",
      path,
    )
    .toArray()[0]?.number;
}

/** The issue file that holds `number`, if one does. */
function selectFilePath(sql: SqlStorage, number: number): string | undefined {
  return (
    sql
      .exec<{ path: string | null }>(
        "SELECT path FROM issue_numbers WHERE kind = 'file' AND number = ?",
        number,
      )
      .toArray()[0]?.path ?? undefined
  );
}

/** The issue files holding any of `numbers`, on whichever branch each is. One read. */
function selectFilePaths(
  sql: SqlStorage,
  numbers: readonly number[],
): { readonly number: number; readonly path: string }[] {
  return sql
    .exec<{ number: number; path: string }>(
      "SELECT number, path FROM issue_numbers WHERE kind = 'file' AND path IS NOT NULL AND number IN (SELECT value FROM json_each(?)) ORDER BY number",
      JSON.stringify(numbers),
    )
    .toArray();
}

/** Which of `numbers` an issue file holds (issue_numbers' kind 'file' with a path). One read. */
function selectFileNumbers(
  sql: SqlStorage,
  numbers: readonly number[],
): Set<number> {
  return new Set(
    sql
      .exec<{ number: number }>(
        "SELECT number FROM issue_numbers WHERE kind = 'file' AND path IS NOT NULL AND number IN (SELECT value FROM json_each(?))",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((r) => r.number),
  );
}

/** An issue file renamed (it keeps its number), or deleted (`to` null frees the path). */
function moveFileNumber(
  sql: SqlStorage,
  from: string,
  to: string | null,
): void {
  sql
    .exec(
      "UPDATE issue_numbers SET path = ? WHERE kind = 'file' AND path = ? RETURNING number",
      to,
      from,
    )
    .toArray();
}

// ---- issues ----

/** What a new issue row holds. Its number comes from allocateNumber. */
type IssueInsert = Issues.Def & {
  readonly isPull: boolean;
  readonly authorRelation: Issues.AuthorRelation;
  readonly milestone: number | null;
  readonly createdAt: Repo.Millis;
};

function insertIssue(sql: SqlStorage, issue: IssueInsert): void {
  sql
    .exec(
      "INSERT INTO issues (number, is_pull, title, body, author_id, author_owner_id, author_via, " +
        "author_via_app, author_relation, milestone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      issue.number,
      issue.isPull ? 1 : 0,
      issue.title,
      issue.body,
      issue.author.accountId,
      issue.author.ownerId,
      issue.author.via ?? null,
      issue.author.viaApp ?? null,
      issue.authorRelation,
      issue.milestone,
      issue.createdAt,
      issue.createdAt,
    )
    .toArray();
  subscribe(
    sql,
    issue.number,
    [issue.author.accountId],
    "author",
    issue.createdAt,
  );
}

/** The issue row's key within this Domain's tables (the Domain is the repository). */
type IssueRowKey = { readonly number: number };

/** The fields of the issue row a write may change; each undefined one is left alone. */
type IssueUpdate = IssueRowKey & {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly state?: Issues.State | undefined;
  readonly stateReason?: Issues.StateReason | null | undefined;
  readonly locked?: boolean | undefined;
  readonly lockReason?: Issues.LockReason | null | undefined;
  readonly milestone?: number | null | undefined;
  readonly closedAt?: Repo.Millis | null | undefined;
  readonly closedBy?: Repo.Actor | null | undefined;
  readonly mergedAt?: Repo.Millis | null | undefined;
  /** Its column on the repository's board (null: none, where its state puts it); a close or reopen without one clears it. */
  readonly boardState?: string | null | undefined;
  /** Its order in that column. */
  readonly boardRank?: string | null | undefined;
  /** Comments added (1) or taken away (-1, a delete) by the write this update ends: the row's count moves with it. */
  readonly commentsDelta?: 1 | -1 | undefined;
  readonly updatedAt: Repo.Millis;
};

/**
 * Change the issue row; bumps its version and updated_at (never backwards). A state that changes
 * moves its parent's count of closed sub-issues with it, and the open counts of the issues it blocks
 * and is blocked by, so every close and reopen keeps them.
 */
function updateIssue(sql: SqlStorage, update: IssueUpdate): void {
  const columns: string[] = [];
  const values: (string | number | null)[] = [];
  if (update.state !== undefined) {
    // Before the row's own update, which this reads the old state from: nothing when the state
    // stays or there's no parent.
    sql
      .exec(
        "UPDATE issues SET sub_closed = sub_closed + (CASE WHEN ?1 = 'closed' THEN 1 ELSE -1 END) " +
          "WHERE number = (SELECT parent FROM issues WHERE number = ?2 AND state <> ?1) RETURNING number",
        update.state,
        update.number,
      )
      .toArray();
    countState(sql, update.number, update.state);
    stateAway(sql, update.number, update.state, update.updatedAt);
  }
  if (update.commentsDelta !== undefined) {
    columns.push("comments = comments + ?");
    values.push(update.commentsDelta);
  }
  if (update.title !== undefined) {
    columns.push("title = ?");
    values.push(update.title);
  }
  if (update.body !== undefined) {
    columns.push("body = ?");
    values.push(update.body);
  }
  if (update.boardState !== undefined) {
    columns.push("board_state = ?");
    values.push(update.boardState);
  } else if (update.state !== undefined) {
    // A close or reopen takes the card out of the column it was moved to: it stands where its state
    // puts it (an UPDATE reads the row as it was, so `state` here is the old one).
    columns.push("board_state = CASE WHEN state = ? THEN board_state END");
    values.push(update.state);
  }
  if (update.boardRank !== undefined) {
    columns.push("board_rank = ?");
    values.push(update.boardRank);
  }
  if (update.state !== undefined) {
    columns.push("state = ?");
    values.push(update.state);
  }
  if (update.stateReason !== undefined) {
    columns.push("state_reason = ?");
    values.push(update.stateReason);
  }
  if (update.locked !== undefined) {
    columns.push("locked = ?");
    values.push(update.locked ? 1 : 0);
  }
  if (update.lockReason !== undefined) {
    columns.push("lock_reason = ?");
    values.push(update.lockReason);
  }
  if (update.milestone !== undefined) {
    columns.push("milestone = ?");
    values.push(update.milestone);
  }
  if (update.closedAt !== undefined) {
    columns.push("closed_at = ?");
    values.push(update.closedAt);
  }
  if (update.closedBy !== undefined) {
    columns.push("closed_by_id = ?", "closed_by_owner_id = ?");
    values.push(
      update.closedBy?.accountId ?? null,
      update.closedBy?.ownerId ?? null,
    );
  }
  if (update.mergedAt !== undefined) {
    columns.push("merged_at = ?");
    values.push(update.mergedAt);
  }
  columns.push("updated_at = MAX(updated_at, ?)", "version = version + 1");
  values.push(update.updatedAt);
  try {
    sql
      .exec(
        "UPDATE issues SET " +
          columns.join(", ") +
          " WHERE number = ? RETURNING number",
        ...values,
        update.number,
      )
      .toArray();
  } catch (error) {
    // Said with the row and what was set: #349 on r24 (2026-12-16) threw here with no message, and
    // nothing said which write or why.
    throw new Error(
      `issue #${String(update.number)}: its update (${columns.join(", ")}) failed: ${errorText(error)}`,
      { cause: error },
    );
  }
}

/** The issue row alone (no labels, assignees or reactions): what ops decide from. */
function selectIssueRow(sql: SqlStorage, number: number): IssueRow | undefined {
  return sql
    .exec<IssueRow>(
      "SELECT " + ISSUE_COLUMNS + " FROM issues i WHERE i.number = ?",
      number,
    )
    .toArray()[0];
}

/** Each of `numbers`' title and author, in one read: what a list of them names. */
function selectHeadlines(
  sql: SqlStorage,
  numbers: readonly number[],
): Map<number, { readonly title: string; readonly author: Repo.Actor }> {
  if (numbers.length === 0) return new Map();
  return new Map(
    sql
      .exec<{
        number: number;
        title: string;
        authorId: number;
        authorOwnerId: number | null;
      }>(
        "SELECT number, title, author_id AS authorId, author_owner_id AS authorOwnerId FROM issues WHERE number IN (SELECT value FROM json_each(?))",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((r) => [
        r.number,
        { title: r.title, author: actorOf(r.authorId, r.authorOwnerId) },
      ]),
  );
}

/** Each of `numbers`' title and how it stands, in one read. An issue file's number has no row here. */
function selectTitles(
  sql: SqlStorage,
  numbers: readonly number[],
): {
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
  readonly state: "open" | "closed" | "merged";
}[] {
  return sql
    .exec<{
      number: number;
      title: string;
      isPull: number;
      state: string;
      mergedAt: number | null;
    }>(
      "SELECT number, title, is_pull AS isPull, state, merged_at AS mergedAt FROM issues WHERE number IN (SELECT value FROM json_each(?))",
      JSON.stringify(numbers),
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      title: r.title,
      isPull: r.isPull === 1,
      state:
        r.mergedAt !== null ? "merged" : r.state === "open" ? "open" : "closed",
    }));
}

/** The whole issue: its row, labels, assignees, milestone and reactions. */
function selectIssue(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.Val | undefined {
  const row = selectIssueRow(sql, number);
  return row === undefined ? undefined : fromIssueRow(sql, repoId, row);
}

/** A parent in another repository, as ISSUE_COLUMNS reads it. */
function elsewhereOf(json: string | null): Issues.Elsewhere | null {
  if (json === null) return null;
  const [repoId, number] = JSON.parse(json) as [number, number];
  return { repoId, number };
}

function fromIssueRow(
  sql: SqlStorage,
  repoId: number,
  row: IssueRow,
): Issues.Val {
  const milestone =
    row.milestone === null
      ? undefined
      : selectMilestone(sql, repoId, row.milestone);
  return {
    repoId,
    number: row.number,
    title: row.title,
    body: row.body,
    author: actorOf(
      row.authorId,
      row.authorOwnerId,
      row.authorVia,
      row.authorViaApp,
    ),
    isPull: row.isPull !== 0,
    authorRelation: oneOf(RELATIONS, row.authorRelation, "none"),
    state: oneOf(STATES, row.state, "open"),
    stateReason: orNull(STATE_REASONS, row.stateReason),
    locked: row.locked !== 0,
    lockReason: orNull(LOCK_REASONS, row.lockReason),
    labels: selectIssueLabels(sql, repoId, row.number),
    assignees: selectAssignees(sql, row.number),
    milestone: milestone ?? null,
    comments: row.comments,
    reactions: selectReactionCounts(sql, "issue", row.number),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: row.closedAt,
    closedBy:
      row.closedById === null
        ? null
        : actorOf(row.closedById, row.closedByOwnerId),
    mergedAt: row.mergedAt,
    parent: row.parent,
    parentElsewhere: elsewhereOf(row.parentElsewhere),
    subIssues: { total: row.subTotal, completed: row.subClosed },
    dependencies: {
      blockedBy: row.blockedByOpen,
      blocking: row.blockingOpen,
      totalBlockedBy: row.blockedByTotal,
      totalBlocking: row.blockingTotal,
    },
    // A type no longer held (deleted from the organization) names nothing.
    type:
      row.typeId === null ? null : (selectHeldType(sql, row.typeId) ?? null),
    // An issue file's version is its blob: an edit is a commit made against it.
    version: row.fileOid ?? String(row.version),
    ...importedField(row.imported),
    ...(row.file === null ? {} : { file: JSON.parse(row.file) as Issues.File }),
  };
}

// ---- issue types ----

type HeldTypeRow = {
  readonly typeId: number;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly isEnabled: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const HELD_TYPE_COLUMNS =
  "type_id AS typeId, name, description, color, is_enabled AS isEnabled, created_at AS createdAt, updated_at AS updatedAt";

const fromHeldType = (r: HeldTypeRow): Issues.TypeVal => ({
  ...r,
  isEnabled: r.isEnabled !== 0,
});

/** When the owner's issue types were last read here; undefined for never. */
function selectTypesReadAt(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ at: number }>("SELECT at FROM issue_types_read WHERE only = 1")
    .toArray()[0]?.at;
}

/** Whether any issue here carries a type: whether the held list names anything. */
function anyTyped(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM issues WHERE type_id IS NOT NULL LIMIT 1").toArray()
      .length > 0
  );
}

/** The owner's issue types as just read (at most 25): held in place of what was. */
function holdTypes(
  sql: SqlStorage,
  types: readonly Issues.TypeVal[],
  now: number,
): void {
  sql.exec("DELETE FROM issue_types_held");
  for (const t of types)
    sql.exec(
      "INSERT INTO issue_types_held (type_id, name, description, color, is_enabled, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
      t.typeId,
      t.name,
      t.description,
      t.color,
      t.isEnabled ? 1 : 0,
      t.createdAt,
      t.updatedAt,
    );
  sql.exec(
    "INSERT INTO issue_types_read (only, at) VALUES (1, ?) ON CONFLICT (only) DO UPDATE SET at = excluded.at",
    now,
  );
}

/** The held type `which` names: its id, or its name in any case. */
function selectHeldType(
  sql: SqlStorage,
  which: number | string,
): Issues.TypeVal | undefined {
  const r = sql
    .exec<HeldTypeRow>(
      "SELECT " +
        HELD_TYPE_COLUMNS +
        " FROM issue_types_held WHERE " +
        (typeof which === "number" ? "type_id = ?" : "name = ? COLLATE NOCASE"),
      which,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromHeldType(r);
}

/** The held types that can be set (enabled), oldest first: the issue page's picker. */
function selectHeldTypes(sql: SqlStorage): Issues.TypeVal[] {
  return sql
    .exec<HeldTypeRow>(
      "SELECT " +
        HELD_TYPE_COLUMNS +
        " FROM issue_types_held WHERE is_enabled = 1 ORDER BY type_id",
    )
    .toArray()
    .map(fromHeldType);
}

/** Set an issue's type (null: none). Leaves version and updated_at to the caller's update. */
function setType(sql: SqlStorage, number: number, typeId: number | null): void {
  sql
    .exec(
      "UPDATE issues SET type_id = ? WHERE number = ? RETURNING number",
      typeId,
      number,
    )
    .toArray();
}

// ---- sub-issues ----

/** `number`'s parent, sub-issues (at most MAX_SUB_ISSUES) and dependencies, as links show them. */
function selectFamily(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.Family {
  const rows = sql
    .exec<{
      readonly number: number;
      readonly title: string;
      readonly state: string;
      readonly stateReason: string | null;
      readonly isParent: number;
    }>(
      "SELECT p.number, p.title, p.state, p.state_reason AS stateReason, 1 AS isParent " +
        "FROM issues c JOIN issues p ON p.number = c.parent WHERE c.number = ? UNION ALL " +
        "SELECT * FROM (SELECT number, title, state, state_reason AS stateReason, 0 AS isParent " +
        "FROM issues WHERE parent = ? ORDER BY sub_position, number)",
      number,
      number,
    )
    .toArray();
  const head = (r: (typeof rows)[number]): Issues.Head => ({
    number: r.number,
    title: r.title,
    state: oneOf(STATES, r.state, "open"),
    stateReason: orNull(STATE_REASONS, r.stateReason),
  });
  const parent = rows.find((r) => r.isParent === 1);
  return {
    parent: parent === undefined ? null : head(parent),
    subIssues: rows.filter((r) => r.isParent === 0).map(head),
    ...selectDependencies(sql, repoId, number),
  };
}

// ---- dependencies ----

/**
 * Before issue `number` becomes `state`: the open counts at the other end of each of its links, at
 * most MAX_DEPENDENCIES each way. Nothing when the state stays.
 */
function countState(
  sql: SqlStorage,
  number: number,
  state: Issues.State,
): void {
  const delta = state === "closed" ? -1 : 1;
  const changes =
    "AND EXISTS (SELECT 1 FROM issues s WHERE s.number = ?2 AND s.state <> ?3) RETURNING number";
  sql
    .exec(
      "UPDATE issues SET blocked_by_open = blocked_by_open + ?1 WHERE number IN " +
        "(SELECT blocked FROM issue_dependencies WHERE blocking = ?2) " +
        changes,
      delta,
      number,
      state,
    )
    .toArray();
  sql
    .exec(
      "UPDATE issues SET blocking_open = blocking_open + ?1 WHERE number IN " +
        "(SELECT blocking FROM issue_dependencies WHERE blocked = ?2) " +
        changes,
      delta,
      number,
      state,
    )
    .toArray();
}

/** Count a link from `blocking` to `blocked` in (1) or out (-1), on both rows. */
function countLink(
  sql: SqlStorage,
  blocked: number,
  blocking: number,
  delta: 1 | -1,
): void {
  const open =
    "(SELECT COUNT(*) FROM issues o WHERE o.number = ?3 AND o.state = 'open')";
  sql
    .exec(
      "UPDATE issues SET blocked_by_total = blocked_by_total + ?1, " +
        "blocked_by_open = blocked_by_open + ?1 * " +
        open +
        " WHERE number = ?2 RETURNING number",
      delta,
      blocked,
      blocking,
    )
    .toArray();
  sql
    .exec(
      "UPDATE issues SET blocking_total = blocking_total + ?1, " +
        "blocking_open = blocking_open + ?1 * " +
        open +
        " WHERE number = ?2 RETURNING number",
      delta,
      blocking,
      blocked,
    )
    .toArray();
}

function hasDependency(
  sql: SqlStorage,
  blocked: number,
  blocking: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_dependencies WHERE blocked = ? AND blocking = ?",
        blocked,
        blocking,
      )
      .toArray().length > 0
  );
}

/**
 * Whether `from` blocks `to`, directly or through other issues: so `to` blocking `from` would make a
 * loop. One query, which follows what each issue blocks, breadth first, until it has reached `most`
 * issues; past them it answers "unknown", so the rows it reads can't grow with the repository.
 */
function blocksThrough(
  sql: SqlStorage,
  from: number,
  to: number,
  most: number,
): "yes" | "no" | "unknown" {
  const rows = sql
    .exec<{ n: number }>(
      "WITH RECURSIVE reach(n) AS (SELECT ? UNION SELECT d.blocked FROM issue_dependencies d " +
        "JOIN reach ON d.blocking = reach.n LIMIT ?) SELECT n FROM reach",
      from,
      most + 1,
    )
    .toArray();
  if (rows.some((r) => r.n === to)) return "yes";
  return rows.length > most ? "unknown" : "no";
}

/** Link them, counted on both. The caller has checked it isn't there. */
function insertDependency(
  sql: SqlStorage,
  blocked: number,
  blocking: number,
  now: number,
): void {
  sql
    .exec(
      "INSERT INTO issue_dependencies (blocked, blocking, added_at) VALUES (?, ?, ?) RETURNING blocked",
      blocked,
      blocking,
      now,
    )
    .toArray();
  countLink(sql, blocked, blocking, 1);
}

// ---- dependencies with another repository's issues (migrations/issue-links/0002) ----

/** One end of a dependency across repositories, as this repository keeps it. */
interface DependencyAway {
  readonly number: number;
  readonly side: "blocked_by" | "blocking";
  readonly repoId: number;
  readonly other: number;
  readonly open: boolean;
  readonly otherOwner: boolean;
  readonly addedAt: number;
}

type DependencyAwayRow = {
  readonly number: number;
  readonly side: string;
  readonly repoId: number;
  readonly other: number;
  readonly open: number;
  readonly otherOwner: number;
  readonly addedAt: number;
};

const AWAY_COLUMNS =
  "number, side, repo_id AS repoId, other, open, other_owner AS otherOwner, added_at AS addedAt";

function fromAwayRow(r: DependencyAwayRow): DependencyAway {
  return {
    number: r.number,
    side: r.side === "blocking" ? "blocking" : "blocked_by",
    repoId: r.repoId,
    other: r.other,
    open: r.open !== 0,
    otherOwner: r.otherOwner !== 0,
    addedAt: r.addedAt,
  };
}

/** `number`'s ends on `side` with issues elsewhere, the latest linked first: at most MAX_DEPENDENCIES. */
function selectDependenciesAway(
  sql: SqlStorage,
  number: number,
  side?: "blocked_by" | "blocking",
): DependencyAway[] {
  return sql
    .exec<DependencyAwayRow>(
      "SELECT " +
        AWAY_COLUMNS +
        " FROM issue_dependencies_elsewhere WHERE number = ?1 AND (?2 IS NULL OR side = ?2) " +
        "ORDER BY added_at DESC, repo_id DESC, other DESC",
      number,
      side ?? null,
    )
    .toArray()
    .map(fromAwayRow);
}

/** The one end `number` keeps on `side` with `other` of `repoId`, if it keeps it. */
function selectDependencyAway(
  sql: SqlStorage,
  number: number,
  side: "blocked_by" | "blocking",
  other: Issues.Elsewhere,
): DependencyAway | undefined {
  return sql
    .exec<DependencyAwayRow>(
      "SELECT " +
        AWAY_COLUMNS +
        " FROM issue_dependencies_elsewhere WHERE number = ? AND side = ? AND repo_id = ? AND other = ?",
      number,
      side,
      other.repoId,
      other.number,
    )
    .toArray()
    .map(fromAwayRow)[0];
}

/** The counts `side` moves on `number`, by `total` links of which `open` are open. */
function countAway(
  sql: SqlStorage,
  number: number,
  side: "blocked_by" | "blocking",
  total: number,
  open: number,
): void {
  const [t, o] =
    side === "blocked_by"
      ? ["blocked_by_total", "blocked_by_open"]
      : ["blocking_total", "blocking_open"];
  sql
    .exec(
      "UPDATE issues SET " +
        t +
        " = " +
        t +
        " + ?, " +
        o +
        " = " +
        o +
        " + ? WHERE number = ? RETURNING number",
      total,
      open,
      number,
    )
    .toArray();
}

/** Keep an end with an issue elsewhere, counted on `number`. The caller has checked it isn't there. */
function insertDependencyAway(sql: SqlStorage, d: DependencyAway): void {
  sql
    .exec(
      "INSERT INTO issue_dependencies_elsewhere (number, side, repo_id, other, open, other_owner, added_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING number",
      d.number,
      d.side,
      d.repoId,
      d.other,
      d.open ? 1 : 0,
      d.otherOwner ? 1 : 0,
      d.addedAt,
    )
    .toArray();
  countAway(sql, d.number, d.side, 1, d.open ? 1 : 0);
}

/** Drop an end with an issue elsewhere, uncounted: what it was, or undefined when it wasn't kept. */
function deleteDependencyAway(
  sql: SqlStorage,
  number: number,
  side: "blocked_by" | "blocking",
  other: Issues.Elsewhere,
): DependencyAway | undefined {
  const had = selectDependencyAway(sql, number, side, other);
  if (had === undefined) return undefined;
  sql
    .exec(
      "DELETE FROM issue_dependencies_elsewhere WHERE number = ? AND side = ? AND repo_id = ? AND other = ? RETURNING number",
      number,
      side,
      other.repoId,
      other.number,
    )
    .toArray();
  countAway(sql, number, side, -1, had.open ? -1 : 0);
  return had;
}

/** The other issue's state, as its repository says it: the end's `open`, and the count with it. */
function setDependencyAwayOpen(
  sql: SqlStorage,
  number: number,
  side: "blocked_by" | "blocking",
  other: Issues.Elsewhere,
  open: boolean,
): boolean {
  const had = selectDependencyAway(sql, number, side, other);
  if (had === undefined) return false;
  if (had.open === open) return true;
  sql
    .exec(
      "UPDATE issue_dependencies_elsewhere SET open = ? WHERE number = ? AND side = ? AND repo_id = ? AND other = ? RETURNING number",
      open ? 1 : 0,
      number,
      side,
      other.repoId,
      other.number,
    )
    .toArray();
  countAway(sql, number, side, 0, open ? 1 : -1);
  return true;
}

/** Whether `number` keeps any end with an issue elsewhere: one seek, for a close or reopen to tell them. */
function hasDependenciesAway(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_dependencies_elsewhere WHERE number = ? LIMIT 1",
        number,
      )
      .toArray().length > 0
  );
}

/** At most `limit` ends with another owner's issues, for a repository turned private to drop. */
function selectOtherOwnersAway(
  sql: SqlStorage,
  limit: number,
): DependencyAway[] {
  return sql
    .exec<DependencyAwayRow>(
      "SELECT " +
        AWAY_COLUMNS +
        " FROM issue_dependencies_elsewhere WHERE other_owner = 1 LIMIT ?",
      limit,
    )
    .toArray()
    .map(fromAwayRow);
}

/**
 * Before issue `number` becomes `state`: when it has ends with issues elsewhere and the state changes,
 * issues/dep-state enqueued, which tells each of them (issues-deps-away.ts). One seek otherwise.
 */
function stateAway(
  sql: SqlStorage,
  number: number,
  state: Issues.State,
  now: number | undefined,
): void {
  const changes = sql
    .exec(
      "SELECT 1 FROM issues i WHERE i.number = ?1 AND i.state <> ?2 AND EXISTS " +
        "(SELECT 1 FROM issue_dependencies_elsewhere e WHERE e.number = ?1)",
      number,
      state,
    )
    .toArray();
  if (changes.length === 0) return;
  QueueSql.enqueue(
    sql,
    { type: "issues/dep-state", number },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now ?? Date.now() },
  );
}

/** Unlink them, counted on both. The caller has checked it's there. */
function deleteDependency(
  sql: SqlStorage,
  blocked: number,
  blocking: number,
): void {
  sql
    .exec(
      "DELETE FROM issue_dependencies WHERE blocked = ? AND blocking = ? RETURNING blocked",
      blocked,
      blocking,
    )
    .toArray();
  countLink(sql, blocked, blocking, -1);
}

/** The numbers of the issues `number` blocks: at most MAX_DEPENDENCIES. */
function selectBlockedNumbers(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ readonly blocked: number }>(
      "SELECT blocked FROM issue_dependencies WHERE blocking = ? ORDER BY blocked",
      number,
    )
    .toArray()
    .map((r) => r.blocked);
}

/** What blocks `number` and what it blocks, the latest linked first: at most MAX_DEPENDENCIES each. */
function selectDependencies(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.Dependencies {
  const side = (own: string, other: string): Issues.Dependency[] =>
    sql
      .exec<{
        readonly number: number;
        readonly title: string;
        readonly state: string;
        readonly stateReason: string | null;
        readonly createdAt: number;
        readonly addedAt: number;
      }>(
        "SELECT i.number, i.title, i.state, i.state_reason AS stateReason, " +
          "i.created_at AS createdAt, d.added_at AS addedAt " +
          "FROM issue_dependencies d JOIN issues i ON i.number = d." +
          other +
          " WHERE d." +
          own +
          " = ? ORDER BY d.added_at DESC, i.number DESC",
        number,
      )
      .toArray()
      .map((r) => ({
        repoId,
        number: r.number,
        title: r.title,
        state: oneOf(STATES, r.state, "open"),
        stateReason: orNull(STATE_REASONS, r.stateReason),
        createdAt: r.createdAt,
        addedAt: r.addedAt,
      }));
  const away = (s: "blocked_by" | "blocking"): Issues.Elsewhere[] =>
    selectDependenciesAway(sql, number, s).map((d) => ({
      repoId: d.repoId,
      number: d.other,
    }));
  return {
    blockedBy: side("blocked", "blocking"),
    blocking: side("blocking", "blocked"),
    away: { blockedBy: away("blocked_by"), blocking: away("blocking") },
  };
}

/**
 * A page of the issues that block `number` (`blocked_by`) or that it blocks (`blocking`), whole, the
 * latest linked first.
 */
function selectDependencyIssues(
  sql: SqlStorage,
  repoId: number,
  number: number,
  side: "blocked_by" | "blocking",
  limit: number,
  skip: number,
): Issues.Val[] {
  const [own, other] =
    side === "blocked_by" ? ["blocked", "blocking"] : ["blocking", "blocked"];
  return sql
    .exec<IssueRow>(
      "SELECT " +
        ISSUE_COLUMNS +
        " FROM issue_dependencies d JOIN issues i ON i.number = d." +
        other +
        " WHERE d." +
        own +
        " = ? ORDER BY d.added_at DESC, i.number DESC LIMIT ? OFFSET ?",
      number,
      limit,
      skip,
    )
    .toArray()
    .map((row) => fromIssueRow(sql, repoId, row));
}

/**
 * `parent`'s sub-issues in their order, here and in other repositories (migrations/issue-links): at
 * most Issues.MAX_SUB_ISSUES, one list.
 */
function selectSubKeys(sql: SqlStorage, parent: number): Issues.SubIssueKey[] {
  return sql
    .exec<{ readonly repoId: number | null; readonly number: number }>(
      "SELECT NULL AS repoId, number, sub_position AS position FROM issues WHERE parent = ?1 " +
        "UNION ALL SELECT repo_id, number, position FROM sub_issues_elsewhere WHERE parent = ?1 " +
        "ORDER BY position, repoId NULLS FIRST, number",
      parent,
    )
    .toArray()
    .map((r) => ({ repoId: r.repoId, number: r.number }));
}

/** Whether two sub-issue keys name the same issue. */
function sameKey(a: Issues.SubIssueKey, b: Issues.SubIssueKey): boolean {
  return a.repoId === b.repoId && a.number === b.number;
}

/** These of this repository's issues, whole, by number: at most Issues.MAX_SUB_ISSUES. */
function selectIssuesByNumber(
  sql: SqlStorage,
  repoId: number,
  numbers: readonly number[],
): Map<number, Issues.Val> {
  if (numbers.length === 0) return new Map();
  return new Map(
    sql
      .exec<IssueRow>(
        "SELECT " +
          ISSUE_COLUMNS +
          " FROM issues i WHERE i.number IN (SELECT value FROM json_each(?))",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((row) => [row.number, fromIssueRow(sql, repoId, row)]),
  );
}

/** `number`'s parent in another repository, if its end names one. */
function selectParentElsewhere(
  sql: SqlStorage,
  number: number,
): Issues.Elsewhere | undefined {
  const [row] = sql
    .exec<{ readonly repoId: number; readonly number: number }>(
      "SELECT repo_id AS repoId, parent AS number FROM issue_parents_elsewhere WHERE number = ?",
      number,
    )
    .toArray();
  return row === undefined
    ? undefined
    : { repoId: row.repoId, number: row.number };
}

/** `number`'s end of a link to a parent in another repository: set, or (null) dropped. */
function setParentElsewhere(
  sql: SqlStorage,
  number: number,
  parent: Issues.Elsewhere | null,
  now: Repo.Millis,
): void {
  if (parent === null) {
    sql
      .exec(
        "DELETE FROM issue_parents_elsewhere WHERE number = ? RETURNING number",
        number,
      )
      .toArray();
    return;
  }
  sql
    .exec(
      "INSERT INTO issue_parents_elsewhere (number, repo_id, parent, added_at) VALUES (?1, ?2, ?3, ?4) " +
        "ON CONFLICT (number) DO UPDATE SET repo_id = ?2, parent = ?3, added_at = ?4 RETURNING number",
      number,
      parent.repoId,
      parent.number,
      now,
    )
    .toArray();
}

/** Whether `parent`'s end lists `sub`, in another repository, as one of its sub-issues. */
function hasSubElsewhere(
  sql: SqlStorage,
  parent: number,
  sub: Issues.Elsewhere,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM sub_issues_elsewhere WHERE parent = ? AND repo_id = ? AND number = ?",
        parent,
        sub.repoId,
        sub.number,
      )
      .toArray().length > 0
  );
}

/** `parent`'s end of a link to `sub` in another repository: added at `position`. */
function insertSubElsewhere(
  sql: SqlStorage,
  parent: number,
  sub: Issues.Elsewhere,
  position: number,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "INSERT INTO sub_issues_elsewhere (parent, repo_id, number, position, added_at) " +
        "VALUES (?, ?, ?, ?, ?) RETURNING parent",
      parent,
      sub.repoId,
      sub.number,
      position,
      now,
    )
    .toArray();
}

/** `parent`'s end of a link to `sub` in another repository, dropped: whether it had one. */
function deleteSubElsewhere(
  sql: SqlStorage,
  parent: number,
  sub: Issues.Elsewhere,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM sub_issues_elsewhere WHERE parent = ? AND repo_id = ? AND number = ? RETURNING parent",
        parent,
        sub.repoId,
        sub.number,
      )
      .toArray().length > 0
  );
}

/**
 * Whether the chain of parents above `number` (itself included) crosses into another repository: the
 * top of its chain here has a parent elsewhere. A chain crosses at most once (issues-subs.ts).
 */
function crossesAbove(sql: SqlStorage, number: number): boolean {
  const chain = selectAncestry(sql, number, Issues.MAX_SUB_DEPTH + 1);
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_parents_elsewhere WHERE number IN (SELECT value FROM json_each(?)) LIMIT 1",
        JSON.stringify(chain),
      )
      .toArray().length > 0
  );
}

/**
 * What hangs from `number` here, walked no further than Issues.MAX_LOOP_WALK issues: how many levels
 * (itself included), and whether it or any of them has a sub-issue in another repository. Undefined
 * when more than that many hang from it, so the walk's rows stay bounded.
 */
function selectBelow(
  sql: SqlStorage,
  number: number,
): { readonly depth: number; readonly crosses: boolean } | undefined {
  const rows = sql
    .exec<{ readonly number: number; readonly depth: number }>(
      "WITH RECURSIVE down(number, depth) AS (SELECT ?1, 1 UNION " +
        "SELECT i.number, down.depth + 1 FROM issues i JOIN down ON i.parent = down.number " +
        "WHERE down.depth < ?2 LIMIT ?3) SELECT number, depth FROM down",
      number,
      Issues.MAX_SUB_DEPTH + 1,
      Issues.MAX_LOOP_WALK + 1,
    )
    .toArray();
  if (rows.length > Issues.MAX_LOOP_WALK) return undefined;
  const crosses =
    sql
      .exec(
        "SELECT 1 FROM sub_issues_elsewhere WHERE parent IN (SELECT value FROM json_each(?)) LIMIT 1",
        JSON.stringify(rows.map((r) => r.number)),
      )
      .toArray().length > 0;
  return { depth: Math.max(...rows.map((r) => r.depth)), crosses };
}

/** Whether `number` or a sub-issue under it here has a sub-issue in another repository (bounded, as selectBelow). */
function crossesBelow(sql: SqlStorage, number: number): boolean {
  return selectBelow(sql, number)?.crosses ?? true;
}

/**
 * `number` and its parents up the chain, nearest first, at most `limit` of them: whether a parent
 * would make a loop, and how deep it sits.
 */
function selectAncestry(
  sql: SqlStorage,
  number: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly number: number }>(
      "WITH RECURSIVE up(number, depth) AS (SELECT ?, 0 UNION ALL " +
        "SELECT i.parent, up.depth + 1 FROM issues i JOIN up ON i.number = up.number " +
        "WHERE i.parent IS NOT NULL AND up.depth + 1 < ?) SELECT number FROM up ORDER BY depth",
      number,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * How many levels hang from `number`, itself included (1 for an issue with no sub-issues), counted
 * no further than `limit`: what it would add below a new parent.
 */
function selectSubDepth(
  sql: SqlStorage,
  number: number,
  limit: number,
): number {
  return (
    sql
      .exec<{ readonly depth: number | null }>(
        "WITH RECURSIVE down(number, depth) AS (SELECT ?, 1 UNION " +
          "SELECT i.number, down.depth + 1 FROM issues i JOIN down ON i.parent = down.number " +
          "WHERE down.depth < ?) SELECT MAX(depth) AS depth FROM down",
        number,
        limit,
      )
      .toArray()[0]?.depth ?? 1
  );
}

/** Set `number`'s parent (null: none), at `position` among its new siblings. Leaves version and updated_at. */
function setParent(
  sql: SqlStorage,
  number: number,
  parent: number | null,
  position: number | null,
): void {
  // The parent it leaves and the one it joins count it, and count it closed if it is: read before
  // the row moves. Nothing when the parent stays.
  const counted = (delta: 1 | -1, which: string): void => {
    sql
      .exec(
        "UPDATE issues SET sub_total = sub_total + ?1, " +
          "sub_closed = sub_closed + (CASE WHEN s.state = 'closed' THEN ?1 ELSE 0 END) " +
          "FROM (SELECT parent AS was, state FROM issues WHERE number = ?2) s " +
          "WHERE issues.number = " +
          which +
          " AND s.was IS NOT ?3 RETURNING issues.number",
        delta,
        number,
        parent,
      )
      .toArray();
  };
  counted(-1, "s.was");
  if (parent !== null) counted(1, "?3");
  sql
    .exec(
      "UPDATE issues SET parent = ?, sub_position = ? WHERE number = ? RETURNING number",
      parent,
      position,
      number,
    )
    .toArray();
}

/**
 * Number `parent`'s sub-issues 1, 2, … in the order given: every one of them, here and elsewhere, at
 * most MAX_SUB_ISSUES.
 */
function orderSubKeys(
  sql: SqlStorage,
  parent: number,
  keys: readonly Issues.SubIssueKey[],
): void {
  const order = JSON.stringify(keys.map((k) => [k.repoId, k.number]));
  sql
    .exec(
      "UPDATE issues SET sub_position = (SELECT CAST(j.key AS INTEGER) + 1 FROM json_each(?) j " +
        "WHERE json_extract(j.value, '$[0]') IS NULL AND json_extract(j.value, '$[1]') = issues.number) " +
        "WHERE parent = ? RETURNING number",
      order,
      parent,
    )
    .toArray();
  sql
    .exec(
      "UPDATE sub_issues_elsewhere SET position = (SELECT CAST(j.key AS INTEGER) + 1 FROM json_each(?1) j " +
        "WHERE json_extract(j.value, '$[0]') = sub_issues_elsewhere.repo_id " +
        "AND json_extract(j.value, '$[1]') = sub_issues_elsewhere.number) " +
        "WHERE parent = ?2 AND EXISTS (SELECT 1 FROM json_each(?1) j " +
        "WHERE json_extract(j.value, '$[0]') = sub_issues_elsewhere.repo_id " +
        "AND json_extract(j.value, '$[1]') = sub_issues_elsewhere.number) RETURNING parent",
      order,
      parent,
    )
    .toArray();
}

/** Bump an issue's version and updated_at, as a change to its sub-issues or parent does. */
function touchIssue(sql: SqlStorage, number: number, now: Repo.Millis): void {
  sql
    .exec(
      "UPDATE issues SET updated_at = MAX(updated_at, ?), version = version + 1 WHERE number = ? RETURNING number",
      now,
      number,
    )
    .toArray();
}

/** A cursor: the sort key and number of the last item of the page before. */
type ListCursor = { readonly key: number; readonly number: number };

function encodeCursor(cursor: ListCursor): string {
  return String(cursor.key) + "." + String(cursor.number);
}

/** The cursor, or undefined for a malformed one (the route refuses it as validation). */
function decodeCursor(cursor: string): ListCursor | undefined {
  const m = /^(-?\d{1,16})\.(\d{1,16})$/.exec(cursor);
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  return { key: Number(m[1]), number: Number(m[2]) };
}

/** The newest `limit` open issues and pull requests, by their titles. */
function selectOpenTitles(
  sql: SqlStorage,
  limit: number,
): { readonly number: number; readonly title: string; isPull: boolean }[] {
  return sql
    .exec<{ number: number; title: string; isPull: number }>(
      "SELECT number, title, is_pull AS isPull FROM issues WHERE state = 'open' ORDER BY number DESC LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({ ...r, isPull: r.isPull === 1 }));
}

/** What a list query matches, in its order: the same rows whether they're read whole or by key. */
interface IssueMatch {
  /** The column (or count) it's ordered by, `sortKey` in what's selected. */
  readonly key: string;
  /** From `FROM` on, ending in `LIMIT ? OFFSET ?`. */
  readonly rest: string;
  readonly values: readonly (string | number)[];
  readonly counts: Issues.Counts;
}

function matchIssues(sql: SqlStorage, query: Issues.Query): IssueMatch {
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (query.pulls !== true) where.push("i.is_pull = 0");
  if (query.numbers !== undefined) {
    where.push("i.number IN (SELECT value FROM json_each(?))");
    values.push(JSON.stringify(query.numbers));
  }
  if (query.author !== undefined) {
    where.push("i.author_id = ?");
    values.push(query.author);
  }
  if (query.assignee === "none")
    where.push(
      "NOT EXISTS (SELECT 1 FROM issue_assignees a WHERE a.number = i.number)",
    );
  else if (query.assignee === "any")
    where.push(
      "EXISTS (SELECT 1 FROM issue_assignees a WHERE a.number = i.number)",
    );
  else if (query.assignee !== undefined) {
    where.push(
      "EXISTS (SELECT 1 FROM issue_assignees a WHERE a.number = i.number AND a.account_id = ?)",
    );
    values.push(query.assignee);
  }
  if (query.mentioned !== undefined) {
    where.push(
      "EXISTS (SELECT 1 FROM issue_mentions m WHERE m.number = i.number AND m.account_id = ?)",
    );
    values.push(query.mentioned);
  }
  if (query.milestone === "none")
    where.push(
      "(i.milestone IS NULL OR i.milestone IN (SELECT number FROM milestones WHERE deleted_at IS NOT NULL))",
    );
  else if (query.milestone === "any")
    where.push(
      "i.milestone IN (SELECT number FROM milestones WHERE deleted_at IS NULL)",
    );
  else if (query.milestone !== undefined) {
    where.push("i.milestone = ?");
    values.push(query.milestone);
  }
  // A type no longer held (deleted by its organization) is no type.
  if (query.type === "none")
    where.push(
      "(i.type_id IS NULL OR i.type_id NOT IN (SELECT type_id FROM issue_types_held))",
    );
  else if (query.type === "*")
    where.push("i.type_id IN (SELECT type_id FROM issue_types_held)");
  else if (query.type !== undefined) {
    where.push(
      "i.type_id IN (SELECT type_id FROM issue_types_held WHERE name = ? COLLATE NOCASE)",
    );
    values.push(query.type);
  }
  for (const name of query.labels ?? []) {
    where.push(
      "EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.label_id = il.label_id " +
        "WHERE il.number = i.number AND l.name = ? AND l.deleted_at IS NULL)",
    );
    values.push(name);
  }
  if (query.since !== undefined) {
    where.push("i.updated_at >= ?");
    values.push(query.since);
  }
  // Unfiltered, the tabs are the kept counts; filtered, they count what the filters match.
  const counts =
    where.length === 0
      ? selectStateCounts(sql, true)
      : where.length === 1 && query.pulls !== true
        ? selectStateCounts(sql, false)
        : countStates(sql, "issues i", where, values);
  const state = query.state ?? "open";
  if (state !== "all") {
    where.push("i.state = ?");
    values.push(state);
  }
  const sort = query.sort ?? "created";
  const key =
    sort === "created"
      ? "i.number"
      : sort === "updated"
        ? "i.updated_at"
        : "i.comments";
  const desc = (query.direction ?? "desc") === "desc";
  const cursor =
    query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  if (cursor !== undefined) {
    where.push(
      "(" +
        key +
        (desc ? " < ?" : " > ?") +
        " OR (" +
        key +
        " = ? AND i.number" +
        (desc ? " < ?" : " > ?") +
        "))",
    );
    values.push(cursor.key, cursor.key, cursor.number);
  }
  const order = desc ? " DESC" : " ASC";
  return {
    key,
    rest:
      " FROM issues i" +
      (where.length > 0 ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY sortKey" +
      order +
      ", i.number" +
      order +
      " LIMIT ? OFFSET ?",
    values,
    counts,
  };
}

/** The first `limit` places in the list `query` asks: what a merge with another list counts by. */
function selectIssuePlaces(
  sql: SqlStorage,
  query: Issues.Query,
  limit: number,
): ListCursor[] {
  const { key, rest, values } = matchIssues(sql, query);
  return sql
    .exec<{ readonly key: number; readonly number: number }>(
      "SELECT s.sortKey AS key, s.number AS number FROM (SELECT i.number, " +
        key +
        " AS sortKey" +
        rest +
        ") s",
      ...values,
      limit,
      0,
    )
    .toArray();
}

/**
 * One page of issues matching `query`, at most `limit`. Keyset paging on (sort key, number), so a
 * page costs the same whatever page it is. A malformed cursor reads as the first page: the route
 * validates cursors before calling.
 */
function selectIssues(
  sql: SqlStorage,
  repoId: number,
  query: Issues.Query,
  limit: number,
  skip = 0,
): Issues.List<Issues.Val> {
  const { key, rest, values, counts } = matchIssues(sql, query);
  const rows = sql
    .exec<IssueRow & { readonly sortKey: number }>(
      "SELECT " + ISSUE_COLUMNS + ", " + key + " AS sortKey" + rest,
      ...values,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => fromIssueRow(sql, repoId, row)),
    next:
      rows.length > limit && last !== undefined
        ? encodeCursor({ key: last.sortKey, number: last.number })
        : null,
    counts,
  };
}

/**
 * Open and closed counts over `from` (which names the issues table `i`) under `where`: a list's
 * tabs, in one aggregate over the same filters as its page.
 */
function countStates(
  sql: SqlStorage,
  from: string,
  where: readonly string[],
  values: readonly (string | number)[],
): Issues.Counts {
  const row = sql
    .exec<{ open: number | null; closed: number | null }>(
      "SELECT SUM(i.state = 'open') AS open, SUM(i.state = 'closed') AS closed FROM " +
        from +
        (where.length > 0 ? " WHERE " + where.join(" AND ") : ""),
      ...values,
    )
    .toArray()[0];
  return { open: row?.open ?? 0, closed: row?.closed ?? 0 };
}

/**
 * The repository's open and closed counts as kept (issues 0023's triggers): issues alone, or
 * with `pulls`, issues and pull requests. Two rows at most, whatever the repository holds.
 */
function selectStateCounts(sql: SqlStorage, pulls: boolean): Issues.Counts {
  const row = sql
    .exec<{ open: number | null; closed: number | null }>(
      "SELECT SUM(open) AS open, SUM(closed) AS closed FROM issue_state_counts WHERE is_pull <= ?",
      pulls ? 1 : 0,
    )
    .toArray()[0];
  return { open: row?.open ?? 0, closed: row?.closed ?? 0 };
}

/** Which of `numbers` exist here, and whether each is a pull request: body autolinks. */
function selectLinkFacts(
  sql: SqlStorage,
  numbers: readonly number[],
): Issues.LinkFacts {
  const wanted = [
    ...new Set(numbers.filter((n) => Number.isSafeInteger(n) && n > 0)),
  ].slice(0, Issues.MAX_LINK_NUMBERS);
  if (wanted.length === 0) return { issues: [] };
  return {
    issues: sql
      .exec<{ number: number; isPull: number }>(
        "SELECT number, is_pull AS isPull FROM issues WHERE number IN (SELECT value FROM json_each(?1)) " +
          // An issue file's number links too: its page goes on to the file.
          "UNION ALL SELECT number, 0 FROM issue_numbers WHERE kind = 'file' AND path IS NOT NULL AND number IN (SELECT value FROM json_each(?1)) " +
          "ORDER BY number",
        JSON.stringify(wanted),
      )
      .toArray()
      .map((row) => ({ number: row.number, pull: row.isPull !== 0 })),
  };
}

/** The text of each of `numbers` that's an issue or pull request here. */
function selectTexts(
  sql: SqlStorage,
  numbers: readonly number[],
): {
  readonly number: number;
  readonly isPull: number;
  readonly body: string;
}[] {
  return sql
    .exec<{ number: number; isPull: number; body: string }>(
      "SELECT number, is_pull AS isPull, body FROM issues WHERE number IN (SELECT value FROM json_each(?)) ORDER BY number",
      JSON.stringify(numbers.slice(0, Issues.MAX_TEXTS)),
    )
    .toArray();
}

/**
 * How many open pulls the repository has: the repo header's count, and its Tenant row's. One row
 * the triggers keep (migration 0007), never a count over the issues.
 */
function countOpenPulls(sql: SqlStorage): number {
  return sql
    .exec<{ count: number }>("SELECT count FROM open_pulls WHERE one = 1")
    .one().count;
}

// ---- labels ----

/** A live label by name (case-insensitive). */
function selectLabelByName(
  sql: SqlStorage,
  repoId: number,
  name: string,
): Issues.LabelVal | undefined {
  const row = sql
    .exec<LabelRow>(
      "SELECT " +
        LABEL_COLUMNS +
        " FROM labels l WHERE l.name = ? AND l.deleted_at IS NULL",
      name,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromLabelRow(repoId, row);
}

/** A label by id, live or tombstoned (a restore reads it); `deletedAt` says which. */
function selectLabelRow(
  sql: SqlStorage,
  labelId: number,
): LabelRow | undefined {
  return sql
    .exec<LabelRow>(
      "SELECT " + LABEL_COLUMNS + " FROM labels l WHERE l.label_id = ?",
      labelId,
    )
    .toArray()[0];
}

/**
 * One page of the repository's live labels, by name, or by when each was made (`created`: its id,
 * the order it was made in), either way up. The cursor is the last name, or the last id.
 */
function selectLabels(
  sql: SqlStorage,
  repoId: number,
  after: string | undefined,
  limit: number,
  skip = 0,
  order: LabelOrder = { sort: "name", direction: "asc" },
): Repo.Page<Issues.LabelVal> {
  const asc = order.direction === "asc";
  const byName = order.sort === "name";
  const key = byName ? "l.name" : "l.label_id";
  const from =
    after === undefined || after === ""
      ? ""
      : " AND " + key + (asc ? " > ?" : " < ?");
  const args: (string | number)[] =
    from === "" ? [] : [byName ? (after ?? "") : Number(after)];
  const rows = sql
    .exec<LabelRow>(
      "SELECT " +
        LABEL_COLUMNS +
        " FROM labels l WHERE l.deleted_at IS NULL" +
        from +
        " ORDER BY " +
        key +
        (asc ? "" : " DESC") +
        " LIMIT ? OFFSET ?",
      ...args,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => fromLabelRow(repoId, row)),
    next:
      rows.length > limit && last !== undefined
        ? byName
          ? last.name
          : String(last.labelId)
        : null,
  };
}

/** The order a page of labels is read in. */
interface LabelOrder {
  readonly sort: "name" | "created";
  readonly direction: "asc" | "desc";
}

function insertLabel(
  sql: SqlStorage,
  repoId: number,
  label: Issues.LabelDef,
  now: number,
): Issues.LabelVal {
  const row = sql
    .exec<LabelRow>(
      "INSERT INTO labels (name, color, description, created_at) VALUES (?, ?, ?, ?) " +
        "RETURNING label_id AS labelId, name, color, description, is_default AS isDefault, deleted_at AS deletedAt",
      label.name,
      label.color,
      label.description,
      now,
    )
    .one();
  return fromLabelRow(repoId, row);
}

function updateLabel(
  sql: SqlStorage,
  repoId: number,
  label: Issues.LabelRef & Issues.LabelDef,
): Issues.LabelVal {
  const row = sql
    .exec<LabelRow>(
      "UPDATE labels SET name = ?, color = ?, description = ? WHERE label_id = ? " +
        "RETURNING label_id AS labelId, name, color, description, is_default AS isDefault, deleted_at AS deletedAt",
      label.name,
      label.color,
      label.description,
      label.labelId,
    )
    .one();
  return fromLabelRow(repoId, row);
}

/** Tombstone a label (`at`), or bring it back (null). Its issue_labels rows stay either way. */
function markLabelDeleted(
  sql: SqlStorage,
  labelId: number,
  at: Repo.Millis | null,
): void {
  sql
    .exec(
      "UPDATE labels SET deleted_at = ? WHERE label_id = ? RETURNING label_id",
      at,
      labelId,
    )
    .toArray();
}

/**
 * Bump the version of every issue a label or milestone is on: one statement, so every ETag that
 * showed it changes. Its cost grows with the issues carrying it, but it's local SQL in this Domain
 * (no subrequests) and indexed (issue_labels_label, issues_milestone): a deliberate choice, since
 * a stale ETag would serve a deleted label. If a repository's label ever carries enough issues for
 * this to stall the object, move it to a bounded actor message that bumps a page at a time.
 */
function touchIssuesWith(
  sql: SqlStorage,
  on: { readonly labelId: number } | { readonly milestone: number },
  now: Repo.Millis,
): void {
  if ("labelId" in on)
    sql
      .exec(
        "UPDATE issues SET version = version + 1, updated_at = MAX(updated_at, ?) " +
          "WHERE number IN (SELECT number FROM issue_labels WHERE label_id = ?) RETURNING number",
        now,
        on.labelId,
      )
      .toArray();
  else
    sql
      .exec(
        "UPDATE issues SET version = version + 1, updated_at = MAX(updated_at, ?) WHERE milestone = ? RETURNING number",
        now,
        on.milestone,
      )
      .toArray();
}

/** The live labels on an issue, by name. */
function selectIssueLabels(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.LabelVal[] {
  return sql
    .exec<LabelRow>(
      "SELECT " +
        LABEL_COLUMNS +
        " FROM issue_labels il JOIN labels l ON l.label_id = il.label_id " +
        "WHERE il.number = ? AND l.deleted_at IS NULL ORDER BY l.name",
      number,
    )
    .toArray()
    .map((row) => fromLabelRow(repoId, row));
}

function insertIssueLabel(
  sql: SqlStorage,
  number: number,
  labelId: number,
): void {
  sql
    .exec(
      "INSERT OR IGNORE INTO issue_labels (number, label_id) VALUES (?, ?) RETURNING number",
      number,
      labelId,
    )
    .toArray();
}

function deleteIssueLabel(
  sql: SqlStorage,
  number: number,
  labelId: number,
): void {
  sql
    .exec(
      "DELETE FROM issue_labels WHERE number = ? AND label_id = ? RETURNING number",
      number,
      labelId,
    )
    .toArray();
}

/**
 * Purge labels tombstoned before `before`, at most `page` of them with their issue_labels rows:
 * one bounded step of the aspect's alarm. Whether more are due.
 */
function purgeLabels(
  sql: SqlStorage,
  before: Repo.Millis,
  page: number,
): boolean {
  const ids = sql
    .exec<{ labelId: number }>(
      "SELECT label_id AS labelId FROM labels WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?",
      before,
      page + 1,
    )
    .toArray()
    .map((r) => r.labelId);
  const now = ids.slice(0, page);
  if (now.length > 0) {
    const list = JSON.stringify(now);
    sql
      .exec(
        "DELETE FROM issue_labels WHERE label_id IN (SELECT value FROM json_each(?)) RETURNING number",
        list,
      )
      .toArray();
    sql
      .exec(
        "DELETE FROM labels WHERE label_id IN (SELECT value FROM json_each(?)) RETURNING label_id",
        list,
      )
      .toArray();
  }
  return ids.length > page;
}

// ---- milestones ----

/** A live milestone. */
function selectMilestone(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.MilestoneVal | undefined {
  const row = selectMilestoneRow(sql, number);
  return row === undefined || row.deletedAt !== null
    ? undefined
    : fromMilestoneRow(repoId, row);
}

/** A milestone, live or tombstoned. */
function selectMilestoneRow(
  sql: SqlStorage,
  number: number,
): MilestoneRow | undefined {
  return sql
    .exec<MilestoneRow>(
      "SELECT " + MILESTONE_COLUMNS + " FROM milestones m WHERE m.number = ?",
      number,
    )
    .toArray()[0];
}

/** A live milestone by title. */
function selectMilestoneByTitle(
  sql: SqlStorage,
  repoId: number,
  title: string,
): Issues.MilestoneVal | undefined {
  const row = sql
    .exec<MilestoneRow>(
      "SELECT " +
        MILESTONE_COLUMNS +
        " FROM milestones m WHERE m.title = ? AND m.deleted_at IS NULL",
      title,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromMilestoneRow(repoId, row);
}

/** One page of live milestones in `state`, by number. */
function selectMilestones(
  sql: SqlStorage,
  repoId: number,
  state: Issues.State | "all",
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Issues.MilestoneVal> {
  const rows = sql
    .exec<MilestoneRow>(
      "SELECT " +
        MILESTONE_COLUMNS +
        " FROM milestones m WHERE m.deleted_at IS NULL AND (? = 'all' OR m.state = ?) AND m.number > ? " +
        "ORDER BY m.number LIMIT ? OFFSET ?",
      state,
      state,
      after,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => fromMilestoneRow(repoId, row)),
    next:
      rows.length > limit ? String(page[page.length - 1]?.number ?? 0) : null,
  };
}

function insertMilestone(
  sql: SqlStorage,
  milestone: Issues.MilestoneDef & {
    readonly state: Issues.State;
    readonly creator: Repo.Actor;
  },
  now: number,
): number {
  return sql
    .exec<{ number: number }>(
      "INSERT INTO milestones (title, description, state, due_on, creator_id, creator_owner_id, created_at, updated_at, closed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      milestone.title,
      milestone.description,
      milestone.state,
      milestone.dueOn,
      milestone.creator.accountId,
      milestone.creator.ownerId,
      now,
      now,
      milestone.state === "closed" ? now : null,
    )
    .one().number;
}

/** Set a milestone's defining fields and state, as a whole (the op merges the patch first). */
function updateMilestone(
  sql: SqlStorage,
  milestone: Issues.MilestoneRef &
    Issues.MilestoneDef & {
      readonly state: Issues.State;
      readonly closedAt: Repo.Millis | null;
    },
  now: number,
): void {
  sql
    .exec(
      "UPDATE milestones SET title = ?, description = ?, due_on = ?, state = ?, closed_at = ?, updated_at = ? " +
        "WHERE number = ? RETURNING number",
      milestone.title,
      milestone.description,
      milestone.dueOn,
      milestone.state,
      milestone.closedAt,
      now,
      milestone.number,
    )
    .toArray();
}

/** Tombstone a milestone (`at`), or bring it back (null). Issues keep its number either way. */
function markMilestoneDeleted(
  sql: SqlStorage,
  number: number,
  at: Repo.Millis | null,
): void {
  sql
    .exec(
      "UPDATE milestones SET deleted_at = ? WHERE number = ? RETURNING number",
      at,
      number,
    )
    .toArray();
}

/** Purge milestones tombstoned before `before`, at most `page`; issues' numbers are cleared. */
function purgeMilestones(
  sql: SqlStorage,
  before: Repo.Millis,
  page: number,
): boolean {
  const numbers = sql
    .exec<{ number: number }>(
      "SELECT number FROM milestones WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?",
      before,
      page + 1,
    )
    .toArray()
    .map((r) => r.number);
  const now = numbers.slice(0, page);
  if (now.length > 0) {
    const list = JSON.stringify(now);
    sql
      .exec(
        "UPDATE issues SET milestone = NULL WHERE milestone IN (SELECT value FROM json_each(?)) RETURNING number",
        list,
      )
      .toArray();
    sql
      .exec(
        "DELETE FROM milestones WHERE number IN (SELECT value FROM json_each(?)) RETURNING number",
        list,
      )
      .toArray();
  }
  return numbers.length > page;
}

// ---- assignees and mentions ----

function selectAssignees(sql: SqlStorage, number: number): Repo.AccountId[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT account_id AS accountId FROM issue_assignees WHERE number = ? ORDER BY account_id",
      number,
    )
    .toArray()
    .map((r) => r.accountId);
}

/**
 * Assign `accountId`, keeping the act that did it (Acts.NOBODY: githost itself, and no one's to start
 * an agent with).
 */
function insertAssignee(
  sql: SqlStorage,
  number: number,
  accountId: Repo.AccountId,
  act: Acts.Id,
): void {
  sql
    .exec(
      "INSERT OR IGNORE INTO issue_assignees (number, account_id, act) VALUES (?, ?, ?) RETURNING number",
      number,
      accountId,
      act,
    )
    .toArray();
  subscribe(sql, number, [accountId], "assign", Date.now());
}

/** An issue's or pull request's assignee, and the act that assigned them. */
interface Assigned {
  readonly accountId: Repo.AccountId;
  readonly act: Acts.Id;
}

/** Issue `number`'s assignees, with who assigned each (at most MAX_ASSIGNEES: one range of the key). */
function selectAssigned(sql: SqlStorage, number: number): Assigned[] {
  return sql
    .exec<{ accountId: number; act: number }>(
      "SELECT account_id AS accountId, act FROM issue_assignees WHERE number = ? ORDER BY account_id",
      number,
    )
    .toArray();
}

function deleteAssignee(
  sql: SqlStorage,
  number: number,
  accountId: Repo.AccountId,
): void {
  sql
    .exec(
      "DELETE FROM issue_assignees WHERE number = ? AND account_id = ? RETURNING number",
      number,
      accountId,
    )
    .toArray();
}

/** Open issues and pull requests `accountId` is assigned, by number, at most `limit`. */
function selectOpenAssignedTo(
  sql: SqlStorage,
  accountId: Repo.AccountId,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT a.number FROM issue_assignees a JOIN issues i ON i.number = a.number " +
        "WHERE a.account_id = ? AND i.state = 'open' ORDER BY a.number LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * Open pull requests `authorId` wrote that don't have `assignee` yet and have room for one, by
 * number, at most `limit`.
 */
function selectOpenPullsWithout(
  sql: SqlStorage,
  authorId: Repo.AccountId,
  assignee: Repo.AccountId,
  room: number,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT i.number FROM issues i WHERE i.author_id = ? AND i.is_pull = 1 AND i.state = 'open' " +
        "AND NOT EXISTS (SELECT 1 FROM issue_assignees a WHERE a.number = i.number AND a.account_id = ?) " +
        "AND (SELECT count(*) FROM issue_assignees a WHERE a.number = i.number) < ? " +
        "ORDER BY i.number LIMIT ?",
      authorId,
      assignee,
      room,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/** Remember that an issue mentioned these accounts (the `mentioned` filter); those it hadn't before. */
function insertMentions(
  sql: SqlStorage,
  number: number,
  accounts: readonly Repo.AccountId[],
): Repo.AccountId[] {
  if (accounts.length === 0) return [];
  subscribe(sql, number, accounts, "mention", Date.now());
  return sql
    .exec<{ accountId: number }>(
      "INSERT OR IGNORE INTO issue_mentions (number, account_id) SELECT ?, value FROM json_each(?) RETURNING account_id AS accountId",
      number,
      JSON.stringify(accounts),
    )
    .toArray()
    .map((r) => r.accountId);
}

// ---- comments ----

/** An item's live comments' bodies, oldest first, at most `limit`: what its search text is made of. */
function selectCommentBodies(
  sql: SqlStorage,
  number: number,
  limit: number,
): string[] {
  return sql
    .exec<{ readonly body: string }>(
      "SELECT body FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "ORDER BY created_at, comment_id LIMIT ?",
      number,
      limit,
    )
    .toArray()
    .map((r) => r.body);
}

type CommentInsert = Issues.CommentDef & {
  readonly authorRelation: Issues.AuthorRelation;
  readonly createdAt: Repo.Millis;
  /** The judged reach choices (issues-reach.ts); none when absent. */
  readonly reach?: Issues.ReachChoices;
};

function insertComment(
  sql: SqlStorage,
  repoId: number,
  comment: CommentInsert,
): Issues.CommentVal {
  const row = sql
    .exec<CommentRow>(
      "INSERT INTO issue_comments (number, author_id, author_owner_id, author_via, author_via_app, author_relation, " +
        "body, created_at, reach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        COMMENT_COLUMNS,
      comment.issue,
      comment.author.accountId,
      comment.author.ownerId,
      comment.author.via ?? null,
      comment.author.viaApp ?? null,
      comment.authorRelation,
      comment.body,
      comment.createdAt,
      IssuesReach.storedReach(comment.reach ?? new Map()),
    )
    .one();
  subscribe(
    sql,
    comment.issue,
    [comment.author.accountId],
    "comment",
    comment.createdAt,
  );
  return fromCommentRow(repoId, row, noReactions());
}

/** A comment's row, live or tombstoned. */
function selectCommentRow(
  sql: SqlStorage,
  commentId: number,
): CommentRow | undefined {
  return sql
    .exec<CommentRow>(
      "SELECT " + COMMENT_COLUMNS + " FROM issue_comments WHERE comment_id = ?",
      commentId,
    )
    .toArray()[0];
}

/** A live comment. */
function selectComment(
  sql: SqlStorage,
  repoId: number,
  commentId: number,
): Issues.CommentVal | undefined {
  const row = selectCommentRow(sql, commentId);
  return row === undefined || row.deletedAt !== null
    ? undefined
    : selectKeptComment(sql, repoId, commentId);
}

/** A comment, live or deleted and still kept: a webhook for its deletion says what it was. */
function selectKeptComment(
  sql: SqlStorage,
  repoId: number,
  commentId: number,
): Issues.CommentVal | undefined {
  const row = selectCommentRow(sql, commentId);
  return row === undefined
    ? undefined
    : fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      );
}

/**
 * One page of an issue's live comments, oldest first, after comment `after`. Oldest by when each was
 * written, then by id: the two differ only for an imported comment (issues-import.ts), written at
 * its commit's time after the file's other comments had their ids. The page key is still a comment
 * id: the page starts after that comment's place, or, when it has been purged, after the newest
 * written up to it.
 */
function selectComments(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Issues.CommentVal> {
  const rows = sql
    .exec<CommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL AND (?2 = 0 OR (created_at, comment_id) > (" +
        "COALESCE((SELECT created_at FROM issue_comments WHERE comment_id = ?2), " +
        "(SELECT MAX(created_at) FROM issue_comments WHERE number = ?1 AND comment_id <= ?2), 0), ?2)) " +
        "ORDER BY created_at, comment_id LIMIT ?3 OFFSET ?4",
      number,
      after,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) =>
      fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      ),
    ),
    next:
      rows.length > limit
        ? String(page[page.length - 1]?.commentId ?? 0)
        : null,
  };
}

const REPO_COMMENTS =
  " FROM issue_comments WHERE deleted_at IS NULL AND comment_id > ? AND COALESCE(updated_at, created_at) >= ?";

/**
 * One page of the repository's live comments, on every issue and pull request, oldest first, after
 * comment `after` and changed at or after `since` (GitHub's `GET /repos/:o/:r/issues/comments`): the
 * comment id's own order. Issue files' comments are the record's (RecordNumbers.repoComments).
 */
function selectRepoComments(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
  skip = 0,
  since = 0,
): Repo.Page<Issues.CommentVal> {
  const rows = sql
    .exec<CommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        REPO_COMMENTS +
        " ORDER BY comment_id LIMIT ? OFFSET ?",
      after,
      since,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) =>
      fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      ),
    ),
    next:
      rows.length > limit
        ? String(page[page.length - 1]?.commentId ?? 0)
        : null,
  };
}

/** How many comments selectRepoComments would pass over with no limit: what a skip spends there. */
function countRepoComments(
  sql: SqlStorage,
  after: number,
  since: number,
): number {
  return sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n" + REPO_COMMENTS, after, since)
    .one().n;
}

/** An issue's last `last` live comments, oldest first: the newest read backwards, then turned. */
function selectLastComments(
  sql: SqlStorage,
  repoId: number,
  number: number,
  last: number,
): Issues.CommentVal[] {
  return sql
    .exec<CommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "ORDER BY created_at DESC, comment_id DESC LIMIT ?",
      number,
      last,
    )
    .toArray()
    .reverse()
    .map((row) =>
      fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      ),
    );
}

function updateCommentBody(
  sql: SqlStorage,
  commentId: number,
  body: string,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "UPDATE issue_comments SET body = ?, updated_at = ?, version = version + 1 WHERE comment_id = ? RETURNING comment_id",
      body,
      now,
      commentId,
    )
    .toArray();
}

/** Tombstone a comment (by whom, when), or bring it back (`at` null). */
function markCommentDeleted(
  sql: SqlStorage,
  commentId: number,
  at: Repo.Millis | null,
  by: Repo.AccountId | null,
): void {
  sql
    .exec(
      "UPDATE issue_comments SET deleted_at = ?, deleted_by = ?, version = version + 1 WHERE comment_id = ? RETURNING comment_id",
      at,
      by,
      commentId,
    )
    .toArray();
}

/** Purge comments tombstoned before `before`, at most `page`, with their reactions. */
function purgeComments(
  sql: SqlStorage,
  before: Repo.Millis,
  page: number,
): boolean {
  const ids = sql
    .exec<{ commentId: number }>(
      "SELECT comment_id AS commentId FROM issue_comments WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?",
      before,
      page + 1,
    )
    .toArray()
    .map((r) => r.commentId);
  const now = ids.slice(0, page);
  if (now.length > 0) {
    const list = JSON.stringify(now);
    sql
      .exec(
        "DELETE FROM reactions WHERE subject_kind = 'issue-comment' AND subject_id IN (SELECT value FROM json_each(?)) RETURNING subject_id",
        list,
      )
      .toArray();
    sql
      .exec(
        "DELETE FROM issue_comments WHERE comment_id IN (SELECT value FROM json_each(?)) RETURNING comment_id",
        list,
      )
      .toArray();
  }
  return ids.length > page;
}

/**
 * The latest live comment on an issue by `author` (or, with `others`, by anyone else), at or
 * before `before`; 0 if none. A pull request's turn-taking reads it.
 */
function selectLastCommentAt(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
  others: boolean,
  before: number,
): number {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(created_at) AS at FROM issue_comments WHERE number = ? AND deleted_at IS NULL AND author_id " +
          (others ? "<>" : "=") +
          " ? AND created_at <= ?",
        number,
        author,
        before,
      )
      .one().at ?? 0
  );
}

/** Who other than `author` commented on an issue in (since, until]. */
function selectCommenters(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
  since: number,
  until: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT DISTINCT author_id AS accountId FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "AND author_id <> ? AND created_at > ? AND created_at <= ?",
      number,
      author,
      since,
      until,
    )
    .toArray()
    .map((r) => r.accountId);
}

// ---- subscriptions ----

/**
 * Subscribe each account to the issue for `reason`, unless it already is, or unsubscribed itself:
 * the first reason stays, and only the account's own watch undoes its unwatch (watchIssue).
 */
function subscribe(
  sql: SqlStorage,
  number: number,
  accounts: readonly number[],
  reason: Issues.SubscribedBy,
  at: number,
): void {
  if (accounts.length === 0) return;
  sql.exec(
    "INSERT OR IGNORE INTO issue_subscriptions (number, account_id, subscribed, reason, at) " +
      "SELECT ?, value, 1, ?, ? FROM json_each(?)",
    number,
    reason,
    at,
    JSON.stringify(accounts),
  );
}

/** The account's own watch (`manual`) or unwatch of the issue, over whatever subscribed it before. */
function watchIssue(
  sql: SqlStorage,
  number: number,
  accountId: number,
  on: boolean,
  at: number,
): void {
  sql.exec(
    "INSERT INTO issue_subscriptions (number, account_id, subscribed, reason, at) VALUES (?, ?, ?, 'manual', ?) " +
      "ON CONFLICT (number, account_id) DO UPDATE SET subscribed = excluded.subscribed, reason = excluded.reason, at = excluded.at",
    number,
    accountId,
    on ? 1 : 0,
    at,
  );
}

/** An account's subscription to the issue: subscribed or not, why and since when; undefined: none. */
function selectSubscription(
  sql: SqlStorage,
  number: number,
  accountId: number,
): Issues.Subscription | undefined {
  const row = sql
    .exec<{ subscribed: number; reason: string; at: number }>(
      "SELECT subscribed, reason, at FROM issue_subscriptions WHERE number = ? AND account_id = ?",
      number,
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : subscriptionOf(number, row);
}

/** A row's subscription; a reason no migration wrote reads as `manual`. */
function subscriptionOf(
  number: number,
  row: { subscribed: number; reason: string; at: number },
): Issues.Subscription {
  return {
    number,
    subscribed: row.subscribed === 1,
    reason: Issues.SUBSCRIBED_BY.find((r) => r === row.reason) ?? "manual",
    at: row.at,
  };
}

/** The issues an account is subscribed to here, by number after `after`, at most `limit`. */
function selectSubscribedBy(
  sql: SqlStorage,
  accountId: number,
  after: number,
  limit: number,
): Issues.Subscription[] {
  return sql
    .exec<{ number: number; subscribed: number; reason: string; at: number }>(
      "SELECT number, subscribed, reason, at FROM issue_subscriptions INDEXED BY issue_subscriptions_account " +
        "WHERE account_id = ? AND subscribed = 1 AND number > ? ORDER BY number LIMIT ?",
      accountId,
      after,
      limit,
    )
    .toArray()
    .map((r) => subscriptionOf(r.number, r));
}

/** Of `accounts`, those who unsubscribed themselves from the issue. */
function selectUnsubscribed(
  sql: SqlStorage,
  number: number,
  accounts: readonly number[],
): Set<number> {
  if (accounts.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ accountId: number }>(
        "SELECT account_id AS accountId FROM issue_subscriptions WHERE number = ? AND subscribed = 0 " +
          "AND account_id IN (SELECT value FROM json_each(?))",
        number,
        JSON.stringify(accounts),
      )
      .toArray()
      .map((r) => r.accountId),
  );
}

/** An issue's subscribers, by account after `after`, at most `limit`: a page of whom it tells. */
function selectSubscribers(
  sql: SqlStorage,
  number: number,
  after: number,
  limit: number,
): { readonly accountId: number; readonly reason: Issues.SubscribedBy }[] {
  return sql
    .exec<{
      accountId: number;
      subscribed: number;
      reason: string;
      at: number;
    }>(
      "SELECT account_id AS accountId, subscribed, reason, at FROM issue_subscriptions WHERE number = ? AND subscribed = 1 " +
        "AND account_id > ? ORDER BY account_id LIMIT ?",
      number,
      after,
      limit,
    )
    .toArray()
    .map((r) => ({
      accountId: r.accountId,
      reason: subscriptionOf(number, r).reason,
    }));
}

/**
 * Everyone an issue has subscribed, whether or not they unsubscribed since, by account after `after`,
 * at most `limit`: a page of who may hold a line about it.
 */
function selectEverSubscribed(
  sql: SqlStorage,
  number: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT account_id AS accountId FROM issue_subscriptions WHERE number = ? AND account_id > ? " +
        "ORDER BY account_id LIMIT ?",
      number,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** Of `accounts`, those the issue has ever subscribed. */
function selectSubscribedOf(
  sql: SqlStorage,
  number: number,
  accounts: readonly number[],
): Set<number> {
  return new Set(
    sql
      .exec<{ accountId: number }>(
        "SELECT account_id AS accountId FROM issue_subscriptions WHERE number = ? " +
          "AND account_id IN (SELECT value FROM json_each(?))",
        number,
        JSON.stringify(accounts),
      )
      .toArray()
      .map((r) => r.accountId),
  );
}

/** Who has commented on an issue, by account after `after`, at most `limit`: a page of participants. */
function selectParticipants(
  sql: SqlStorage,
  number: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT DISTINCT author_id AS accountId FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "AND author_id > ? ORDER BY author_id LIMIT ?",
      number,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** What an account has authored here: pull requests, and how many of them merged (author_association). */
type AuthorHistory = { readonly pulls: number; readonly mergedPulls: number };

function selectAuthorHistory(
  sql: SqlStorage,
  accountId: Repo.AccountId,
): AuthorHistory {
  return sql
    .exec<AuthorHistory>(
      "SELECT COUNT(*) AS pulls, COUNT(merged_at) AS mergedPulls FROM issues WHERE author_id = ? AND is_pull = 1",
      accountId,
    )
    .one();
}

// ---- reactions ----

function selectReactionCounts(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  subjectId: number,
): Issues.ReactionCounts {
  const out = noReactions();
  const counts: Record<Issues.Reaction, number> = { ...out.counts };
  let total = 0;
  for (const row of sql
    .exec<{ content: string; n: number }>(
      "SELECT content, n FROM reaction_counts WHERE subject_kind = ? AND subject_id = ?",
      subject,
      subjectId,
    )
    .toArray()) {
    const content = Issues.REACTIONS.find((r) => r === row.content);
    if (content === undefined) continue;
    counts[content] = row.n;
    total += row.n;
  }
  return { total, counts };
}

/** One page of a subject's reactions, oldest first; `after` is the last `at` and account seen. */
/** A page of a subject's reactions, oldest first, and where the next resumes (null at the end). */
interface ReactionPage {
  readonly items: Issues.ReactionVal[];
  readonly next: string | null;
}

function selectReactions(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  subjectId: number,
  limit: number,
  after?: Issues.ReactionCursor,
  q: {
    readonly skip?: number | undefined;
    readonly content?: Issues.Reaction | undefined;
  } = {},
): ReactionPage {
  const a = after ?? { at: -1, account: -1, content: "" };
  const rows = sql
    .exec<{ account: number; content: string; at: number }>(
      "SELECT account_id AS account, content, at FROM reactions WHERE subject_kind = ?1 AND subject_id = ?2 " +
        "AND (at, account_id, content) > (?3, ?4, ?5) AND (?6 IS NULL OR content = ?6) " +
        "ORDER BY at, account_id, content LIMIT ?7 OFFSET ?8",
      subject,
      subjectId,
      a.at,
      a.account,
      a.content,
      q.content ?? null,
      limit + 1,
      q.skip ?? 0,
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.flatMap((row) => {
      const content = Issues.REACTIONS.find((r) => r === row.content);
      return content === undefined
        ? []
        : [{ subject, subjectId, account: row.account, content, at: row.at }];
    }),
    next:
      rows.length > limit && last !== undefined
        ? String(last.at) + "." + String(last.account) + "." + last.content
        : null,
  };
}

/** The reactions `account` left on one subject: the viewer's own, which the page shows pressed. */
function selectOwnReactions(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  subjectId: number,
  account: Repo.AccountId,
): Issues.Reaction[] {
  return sql
    .exec<{ content: string }>(
      "SELECT content FROM reactions WHERE subject_kind = ? AND subject_id = ? AND account_id = ? " +
        "ORDER BY at",
      subject,
      subjectId,
      account,
    )
    .toArray()
    .flatMap((row) => Issues.REACTIONS.filter((r) => r === row.content));
}

/** The reactions `account` left on any of `ids`: a page's comments, in one read. */
function selectReacted(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  ids: readonly number[],
  account: Repo.AccountId,
): Issues.Reacted[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{ id: number; content: string }>(
      "SELECT subject_id AS id, content FROM reactions WHERE subject_kind = ? " +
        "AND subject_id IN (SELECT value FROM json_each(?)) AND account_id = ?",
      subject,
      JSON.stringify(ids),
      account,
    )
    .toArray()
    .flatMap((row) =>
      Issues.REACTIONS.filter((r) => r === row.content).map((content) => ({
        subject,
        subjectId: row.id,
        content,
      })),
    );
}

/** Add a reaction; whether it's new (a repeat is no change). */
function insertReaction(
  sql: SqlStorage,
  reaction: Issues.ReactionVal,
): boolean {
  return (
    sql
      .exec(
        "INSERT OR IGNORE INTO reactions (subject_kind, subject_id, account_id, content, at) VALUES (?, ?, ?, ?, ?) RETURNING at",
        reaction.subject,
        reaction.subjectId,
        reaction.account,
        reaction.content,
        reaction.at,
      )
      .toArray().length > 0
  );
}

/** Remove a reaction; whether there was one. */
function deleteReaction(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  subjectId: number,
  account: Repo.AccountId,
  content: Issues.Reaction,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM reactions WHERE subject_kind = ? AND subject_id = ? AND account_id = ? AND content = ? RETURNING at",
        subject,
        subjectId,
        account,
        content,
      )
      .toArray().length > 0
  );
}

// ---- the timeline ----

function insertEvent(
  sql: SqlStorage,
  number: number,
  actor: Repo.Actor | null,
  data: Issues.EventData,
  at: Repo.Millis,
): number {
  return sql
    .exec<{ eventId: number }>(
      "INSERT INTO issue_events (number, event, actor_id, actor_owner_id, actor_via, actor_via_app, at, data) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING event_id AS eventId",
      number,
      data.event,
      actor?.accountId ?? null,
      actor?.ownerId ?? null,
      actor?.via ?? null,
      actor?.viaApp ?? null,
      at,
      JSON.stringify(data),
    )
    .one().eventId;
}

/**
 * Whether issue `number` already records a cross-reference from that source: a seek on
 * issue_events_xref, whose expressions this query repeats exactly.
 */
function hasCrossReference(
  sql: SqlStorage,
  number: number,
  sourceRepoId: number,
  sourceNumber: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_events WHERE event = 'cross-referenced' AND number = ? " +
          "AND json_extract(data, '$.sourceRepoId') = ? AND json_extract(data, '$.sourceNumber') = ? LIMIT 1",
        number,
        sourceRepoId,
        sourceNumber,
      )
      .toArray().length > 0
  );
}

/**
 * The text by which `sourceNumber` in `sourceRepoId` first named issue `number` (the comment, or null
 * for its body): the one its line was told from. Undefined when it never named it here. A source in
 * another repository is recorded without it, so it's null.
 */
function selectCrossReferenceText(
  sql: SqlStorage,
  number: number,
  sourceRepoId: number,
  sourceNumber: number,
): number | null | undefined {
  const [row] = sql
    .exec<{ commentId: number | null }>(
      "SELECT json_extract(data, '$.sourceComment') AS commentId FROM issue_events WHERE event = 'cross-referenced' " +
        "AND number = ? AND json_extract(data, '$.sourceRepoId') = ? AND json_extract(data, '$.sourceNumber') = ? LIMIT 1",
      number,
      sourceRepoId,
      sourceNumber,
    )
    .toArray();
  return row === undefined ? undefined : (row.commentId ?? null);
}

/** One page of an issue's timeline events, oldest first, after event `after`. */
function selectEvents(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Issues.EventVal> {
  const rows = sql
    .exec<EventRow>(
      "SELECT " +
        EVENT_COLUMNS +
        " FROM issue_events WHERE number = ? AND event_id > ? ORDER BY event_id LIMIT ? OFFSET ?",
      number,
      after,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => fromEventRow(sql, repoId, row)),
    next:
      rows.length > limit ? String(page[page.length - 1]?.eventId ?? 0) : null,
  };
}

// ---- the timeline window ----

/** A timeline item's place in the order (at, kind, id): its time, its kind and its id. */
type TimelineKey = {
  readonly at: number;
  readonly kind: "comment" | "event";
  readonly id: number;
};

const KEY_COLUMNS =
  "SELECT 'comment' AS kind, comment_id AS id, created_at AS at FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL";
const EVENT_KEY_COLUMNS =
  "SELECT 'event' AS kind, event_id AS id, at FROM issue_events WHERE number = ?1";

/**
 * The first `limit` items of an issue's timeline from one end (oldest first, or newest first when
 * `newest`), skipping `skip`: each kind is one walk of its timeline index (migration 4) for at most
 * skip + limit rows, and only those are merged in time order (at, kind, id). The head and the tail
 * read about 2 × limit rows however long the timeline is; `skip` is only the older offset slice's.
 */
function timelineKeys(
  sql: SqlStorage,
  number: number,
  skip: number,
  limit: number,
  newest: boolean,
): TimelineKey[] {
  if (limit <= 0) return [];
  const d = newest ? " DESC" : "";
  return sql
    .exec<TimelineKey>(
      "SELECT kind, id, at FROM (" +
        `SELECT * FROM (${KEY_COLUMNS} ORDER BY created_at${d}, comment_id${d} LIMIT ?2) ` +
        `UNION ALL SELECT * FROM (${EVENT_KEY_COLUMNS} ORDER BY at${d}, event_id${d} LIMIT ?2)` +
        `) ORDER BY at${d}, kind${d}, id${d} LIMIT ?3 OFFSET ?4`,
      number,
      skip + limit,
      limit,
      skip,
    )
    .toArray();
}

/**
 * The first `limit` items after `after` (null: from the start), oldest first: each kind seeks its
 * timeline index to the key and walks at most `limit` rows, so a page reads about 2 × limit rows
 * wherever it is. 'comment' sorts before 'event' at one time, so after a comment the events at its
 * time all follow, and after an event no comment at its time does.
 */
function timelineKeysAfter(
  sql: SqlStorage,
  number: number,
  after: TimelineKey | null,
  limit: number,
): TimelineKey[] {
  if (limit <= 0) return [];
  const at = after?.at ?? -1;
  const commentId =
    after === null
      ? -1
      : after.kind === "comment"
        ? after.id
        : Number.MAX_SAFE_INTEGER;
  const eventId = after === null ? -1 : after.kind === "event" ? after.id : -1;
  return sql
    .exec<TimelineKey>(
      "SELECT kind, id, at FROM (" +
        `SELECT * FROM (${KEY_COLUMNS} AND (created_at, comment_id) > (?2, ?3) ORDER BY created_at, comment_id LIMIT ?5) ` +
        `UNION ALL SELECT * FROM (${EVENT_KEY_COLUMNS} AND (at, event_id) > (?2, ?4) ORDER BY at, event_id LIMIT ?5)` +
        ") ORDER BY at, kind, id LIMIT ?5",
      number,
      at,
      commentId,
      eventId,
      limit,
    )
    .toArray();
}

/** Before every item: (0, comment, 0) sorts ahead of any comment or event written since 1970. */
const START: TimelineKey = { at: 0, kind: "comment", id: 0 };

/** Whether key `a` comes before key `b` in the timeline's order. */
function before(a: TimelineKey, b: TimelineKey): boolean {
  if (a.at !== b.at) return a.at < b.at;
  if (a.kind !== b.kind) return a.kind < b.kind;
  return a.id < b.id;
}

/** How many live comments and events an issue's timeline holds: two counts over its indexes. */
function countTimeline(sql: SqlStorage, number: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL) + " +
        "(SELECT COUNT(*) FROM issue_events WHERE number = ?1) AS n",
      number,
    )
    .one().n;
}

/** The wire form of a cursor: `<at>.<c|e>.<id>.<offset>`. */
function timelineCursor(key: TimelineKey, offset: number): string {
  return (
    String(key.at) +
    "." +
    (key.kind === "comment" ? "c" : "e") +
    "." +
    String(key.id) +
    "." +
    String(offset)
  );
}

/** An item's weight against a read's byte budget: a comment's body, an event's facts. */
function timelineSize(item: Issues.TimelineItem): number {
  return item.kind === "comment"
    ? item.comment.body.length
    : JSON.stringify(item.event.data).length;
}

/** A timeline item read by its key; undefined when it isn't there. */
function timelineItem(
  sql: SqlStorage,
  repoId: number,
  key: TimelineKey,
): Issues.TimelineItem | undefined {
  if (key.kind === "comment") {
    const comment = selectComment(sql, repoId, key.id);
    return comment === undefined ? undefined : { kind: "comment", comment };
  }
  const event = selectEvent(sql, repoId, key.id);
  return event === undefined ? undefined : { kind: "event", event };
}

/** An item read, with its key. */
type Keyed = {
  readonly key: TimelineKey;
  readonly item: Issues.TimelineItem;
};

/**
 * Items read in key order while they fit `budget` (the first always does when `first`): what fit,
 * with their keys. A read stops at the first that doesn't, so what it returns is contiguous.
 */
function readWithin(
  sql: SqlStorage,
  repoId: number,
  keys: readonly TimelineKey[],
  budget: { left: number },
  first: boolean,
): Keyed[] {
  const out: Keyed[] = [];
  for (const key of keys) {
    const item = timelineItem(sql, repoId, key);
    if (item === undefined) continue;
    const size = timelineSize(item);
    if (size > budget.left && !(first && out.length === 0)) break;
    budget.left -= size;
    out.push({ key, item });
  }
  return out;
}

const itemsOf = (read: readonly Keyed[]): Issues.TimelineItem[] =>
  read.map((r) => r.item);

/**
 * GET /issues/:n/timeline's page: items after `after` (null: from the start), at most `limit`,
 * while they fit `maxBytes` (the first always does). About 2 × limit rows wherever the page is;
 * `next` is a cursor after the last item returned.
 */
function selectTimeline(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: Issues.TimelineCursor | null,
  limit: number,
  maxBytes: number = Issues.TIMELINE_BYTES,
): Repo.Page<Issues.TimelineItem> {
  const keys = timelineKeysAfter(sql, number, after, limit + 1);
  const read = readWithin(
    sql,
    repoId,
    keys.slice(0, limit),
    { left: maxBytes },
    true,
  );
  const last = read.at(-1);
  return {
    items: itemsOf(read),
    next:
      keys.length > read.length && last !== undefined
        ? timelineCursor(last.key, (after?.offset ?? 0) + read.length)
        : null,
  };
}

function selectEvent(
  sql: SqlStorage,
  repoId: number,
  eventId: number,
): Issues.EventVal | undefined {
  const row = sql
    .exec<EventRow>(
      "SELECT " + EVENT_COLUMNS + " FROM issue_events WHERE event_id = ?",
      eventId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromEventRow(sql, repoId, row);
}

/** Where a window's slice starts: after a cursor (`timelineAfter`), or at an offset (`timelineFrom`). */
type SliceFrom =
  | { readonly after: Issues.TimelineCursor }
  | { readonly offset: number };

/**
 * An issue's timeline window: the head, the tail, and a middle slice when asked. The slice lies
 * between the head and the tail; an empty one is still a slice.
 *
 * Bounded twice: at most TIMELINE_HEAD + TIMELINE_TAIL + TIMELINE_SLICE items, and their bodies
 * within `maxBytes` (TIMELINE_BYTES). The budget goes to the tail first (the newest, what a reader
 * came for), then the head, then the slice; each part that runs out ends early, so the tail starts
 * later (`tailFrom`), the head is shorter, or the slice is, and the gap between them is what a page
 * loads next (`headNext`, the slice's `next`). The tail always holds its newest item, and a slice
 * its first. Rows: the two ends and a slice after a cursor each read about twice their length,
 * wherever they are; only the total counts the whole (two index counts), and an offset slice
 * (`timelineFrom`) walks its offset.
 */
function selectTimelineWindow(
  sql: SqlStorage,
  repoId: number,
  number: number,
  slice: SliceFrom | undefined,
  maxBytes: number = Issues.TIMELINE_BYTES,
): Issues.TimelineWindow {
  const total = countTimeline(sql, number);
  const headCount = Math.min(total, Issues.TIMELINE_HEAD);
  const nominalTail = Math.max(headCount, total - Issues.TIMELINE_TAIL);
  const budget = { left: maxBytes };
  // Newest first, so a cut keeps the newest; then back in time order.
  const tail = readWithin(
    sql,
    repoId,
    timelineKeys(sql, number, 0, total - nominalTail, true),
    budget,
    true,
  ).reverse();
  const tailFrom = total - tail.length;
  const tailKey = tail[0]?.key;
  const head = readWithin(
    sql,
    repoId,
    timelineKeysAfter(sql, number, null, Math.min(headCount, tailFrom)),
    budget,
    false,
  );
  // The head's last key, or the start of the timeline (before any item) when the head is empty.
  const headEnd = head.at(-1)?.key ?? START;
  /** A cursor after `last`, `end` items in; null when that's the tail's start. */
  const gapAfter = (last: TimelineKey, end: number): string | null =>
    end >= tailFrom ? null : timelineCursor(last, end);
  let middle: Issues.TimelineWindow["middle"] = null;
  if (slice !== undefined) {
    let start: number;
    let from: TimelineKey;
    let keys: TimelineKey[];
    if ("after" in slice) {
      // Never before the head's end: a cursor from an older read can't repeat what the head shows.
      const a = slice.after;
      const atHead = a.offset < head.length || !before(headEnd, a);
      from = atHead ? headEnd : a;
      start = atHead ? head.length : Math.min(a.offset, tailFrom);
      keys = timelineKeysAfter(sql, number, from, Issues.TIMELINE_SLICE).filter(
        (k) => tailKey === undefined || before(k, tailKey),
      );
    } else {
      start = Math.min(Math.max(slice.offset, head.length), tailFrom);
      const end = Math.min(start + Issues.TIMELINE_SLICE, tailFrom);
      keys = timelineKeys(sql, number, start, end - start, false);
      from = headEnd;
    }
    // A slice asked for always makes progress, however much the tail and head took.
    const read = readWithin(sql, repoId, keys, budget, true);
    middle = {
      from: start,
      items: itemsOf(read),
      next: gapAfter(read.at(-1)?.key ?? from, start + read.length),
    };
  }
  return {
    total,
    head: itemsOf(head),
    headNext: gapAfter(headEnd, head.length),
    middle,
    tailFrom,
    tail: itemsOf(tail),
  };
}

// ---- pickers ----

/** The first `limit` live labels whose name contains `q` (any case), and how many match in all. */
function selectLabelPicker(
  sql: SqlStorage,
  repoId: number,
  q: string,
  limit: number,
): Issues.Picker<Issues.LabelVal> {
  const filter =
    " FROM labels l WHERE l.deleted_at IS NULL AND instr(lower(l.name), lower(?)) > 0";
  return {
    items: sql
      .exec<LabelRow>(
        "SELECT " + LABEL_COLUMNS + filter + " ORDER BY l.name LIMIT ?",
        q,
        limit,
      )
      .toArray()
      .map((row) => fromLabelRow(repoId, row)),
    total: sql.exec<{ n: number }>("SELECT COUNT(*) AS n" + filter, q).one().n,
  };
}

/**
 * The first `limit` milestones in `state` whose title contains `q`, and the total: open before
 * closed, then soonest due first.
 */
function selectMilestonePicker(
  sql: SqlStorage,
  repoId: number,
  q: string,
  state: "open" | "closed" | "all",
  limit: number,
): Issues.Picker<Issues.MilestoneVal> {
  const filter =
    " FROM milestones m WHERE m.deleted_at IS NULL" +
    (state === "all" ? "" : " AND m.state = '" + state + "'") +
    " AND instr(lower(m.title), lower(?)) > 0";
  return {
    items: sql
      .exec<MilestoneRow>(
        "SELECT " +
          MILESTONE_COLUMNS +
          filter +
          " ORDER BY m.state <> 'open', m.due_on IS NULL, m.due_on, m.number LIMIT ?",
        q,
        limit,
      )
      .toArray()
      .map((row) => fromMilestoneRow(repoId, row)),
    total: sql.exec<{ n: number }>("SELECT COUNT(*) AS n" + filter, q).one().n,
  };
}

// ---- the retention sweep's mark ----

/** Set the sweep's mark to `due` if it's unset; whether it was (the caller then enqueues issues/sweep). */
function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE issues_sweep SET due = ? WHERE one = 1 AND due IS NULL RETURNING due",
        due,
      )
      .toArray().length > 0
  );
}

/** Set the mark to the next due time, or clear it (null). */
function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql
    .exec("UPDATE issues_sweep SET due = ? WHERE one = 1 RETURNING due", due)
    .toArray();
}

/** A version's `kept_until` that never comes: an imported body's (issues-import.ts), kept for good. */
const KEPT_FOR_GOOD = Number.MAX_SAFE_INTEGER;

/**
 * When the next kept version expires, or null. Every tombstone has a version of the same time, so
 * this is when the next tombstone is due too. A version kept for good is never due.
 */
function selectNextSweepDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(kept_until) AS due FROM issues_versions WHERE kept_until < ?",
      KEPT_FOR_GOOD,
    )
    .one().due;
}

export type {
  DependencyAway,
  Assigned,
  SliceFrom,
  ClosingRow,
  IssueRow,
  IssueInsert as Insert,
  IssueUpdate as Update,
  LabelRow,
  MilestoneRow,
  CommentRow,
  CommentInsert,
};
// ---- closing ranges (issues-closing.ts) ----

type ClosingRow = {
  readonly id: number;
  readonly actorId: number | null;
  readonly actorOwnerId: number | null;
  /** The act that moved the branch (acts). */
  readonly act: number;
  readonly old: string;
  readonly new: string;
  readonly started: number;
  readonly start: string | null;
  readonly done: number;
  readonly attempts: number;
  readonly failingSince: number | null;
};

const CLOSING_COLUMNS =
  "id, actor_id AS actorId, actor_owner_id AS actorOwnerId, " +
  "act, old, new, started, start, done, " +
  "attempts, failing_since AS failingSince";

/**
 * A range for `act`, which moved the branch from `old` to `new`. When the newest range is that act's
 * and no step has begun reading it, it's widened to `new` (its id returned, nothing to enqueue):
 * widening one being read would lose what it gained, and widening past another pusher's would credit
 * their commits to this one. Else a new range (`created`).
 */
function putClosing(
  sql: SqlStorage,
  act: Acts.Def,
  old: string,
  next: string,
): { readonly id: number; readonly created: boolean } {
  const actId = ActsSql.put(sql, act);
  const newest = sql
    .exec<{ id: number; act: number; started: number }>(
      "SELECT id, act, started FROM issue_closing ORDER BY id DESC LIMIT 1",
    )
    .toArray()[0];
  if (newest !== undefined && newest.started === 0 && newest.act === actId) {
    sql.exec("UPDATE issue_closing SET new = ? WHERE id = ?", next, newest.id);
    return { id: newest.id, created: false };
  }
  const by = Acts.actorOf(act);
  const id = sql
    .exec<{ id: number }>(
      "INSERT INTO issue_closing (actor_id, actor_owner_id, act, old, new) VALUES (?, ?, ?, ?, ?) RETURNING id",
      by?.accountId ?? null,
      by?.ownerId ?? null,
      actId,
      old,
      next,
    )
    .one().id;
  return { id, created: true };
}

function selectClosing(sql: SqlStorage, id: number): ClosingRow | undefined {
  return sql
    .exec<ClosingRow>(
      "SELECT " + CLOSING_COLUMNS + " FROM issue_closing WHERE id = ?",
      id,
    )
    .toArray()[0];
}

/** A step begins reading the range: it's no longer widened. */
function startClosing(sql: SqlStorage, id: number): void {
  sql.exec("UPDATE issue_closing SET started = 1 WHERE id = ?", id);
}

/** The next page walks from `start` (JSON commit ids); a read succeeded. */
function pageClosing(sql: SqlStorage, id: number, start: string): void {
  sql.exec(
    "UPDATE issue_closing SET start = ?, done = 0, attempts = 0, failing_since = NULL WHERE id = ?",
    start,
    id,
  );
}

/** The current page handled through its `done` oldest commits; a read succeeded. */
function partClosing(sql: SqlStorage, id: number, done: number): void {
  sql.exec(
    "UPDATE issue_closing SET done = ?, attempts = 0, failing_since = NULL WHERE id = ?",
    done,
    id,
  );
}

/** A failed read counted: the attempts in a row, and when the first of them was. */
function failClosing(
  sql: SqlStorage,
  id: number,
  now: number,
): { readonly attempts: number; readonly failingSince: number } {
  return sql
    .exec<{ attempts: number; failingSince: number }>(
      "UPDATE issue_closing SET attempts = attempts + 1, failing_since = COALESCE(failing_since, ?) " +
        "WHERE id = ? RETURNING attempts, failing_since AS failingSince",
      now,
      id,
    )
    .one();
}

/** Whether `commit` has already closed issue `number` (a page read again closes nothing twice). */
function closedByCommit(
  sql: SqlStorage,
  number: number,
  commit: string,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_events WHERE number = ? AND event = 'closed' AND json_extract(data, '$.commitOid') = ? LIMIT 1",
        number,
        commit,
      )
      .toArray().length > 0
  );
}

/** Whether issue `number` already says `commit` mentioned it (a page read again adds nothing). */
function referencedByCommit(
  sql: SqlStorage,
  number: number,
  commit: string,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_events WHERE number = ? AND event = 'referenced' AND json_extract(data, '$.commitOid') = ? LIMIT 1",
        number,
        commit,
      )
      .toArray().length > 0
  );
}

function deleteClosing(sql: SqlStorage, id: number): void {
  sql.exec("DELETE FROM issue_closing WHERE id = ?", id);
}

/** That `accountId` heard the event `seq` that told it of a mention: its Inbox's word (inbox/mentions/). */
interface MentionHeard {
  readonly seq: number;
  readonly accountId: number;
  readonly at: number;
  /** The session whose credential acknowledged it; null when it wasn't a session's. */
  readonly session: string | null;
}

/**
 * The agents a comment mentions, not yet heard, and the event `toldSeq` that tells them: its own
 * comment_created (events/record.ts), or for an issue file's comment, the push's record.file_changed
 * (record-ops.ts).
 */
function insertMentioned(
  sql: SqlStorage,
  subject: { readonly kind: string; readonly id: string },
  agentIds: readonly number[],
  toldSeq: number,
): void {
  for (const id of agentIds)
    sql.exec(
      "INSERT OR IGNORE INTO mention_heard (subject_kind, subject_id, account_id, told_seq) VALUES (?, ?, ?, ?)",
      subject.kind,
      subject.id,
      id,
      toldSeq,
    );
}

/**
 * Keep when each agent heard the comments that mentioned it: the first time only. An event that
 * told the account of no mention keeps nothing; one push's file_changed may tell of several
 * comments. Returns how many were kept.
 */
function insertMentionsHeard(
  sql: SqlStorage,
  heard: readonly MentionHeard[],
): number {
  let kept = 0;
  for (const h of heard)
    kept += sql.exec(
      "UPDATE mention_heard SET heard_at = ?, heard_in = ? " +
        "WHERE account_id = ? AND told_seq = ? AND heard_at IS NULL",
      h.at,
      h.session,
      h.accountId,
      h.seq,
    ).rowsWritten;
  return kept;
}

/** When each mentioned account heard each of `commentIds`, by comment id: one query. */
function selectMentionsHeard(
  sql: SqlStorage,
  commentIds: readonly number[],
): ReadonlyMap<number, readonly Issues.MentionHeard[]> {
  const out = new Map<number, Issues.MentionHeard[]>();
  if (commentIds.length === 0) return out;
  for (const r of sql
    .exec<{
      readonly id: string;
      readonly accountId: number;
      readonly at: number | null;
      readonly session: string | null;
    }>(
      "SELECT subject_id AS id, account_id AS accountId, heard_at AS at, heard_in AS session " +
        "FROM mention_heard WHERE subject_kind = 'issue-comment' " +
        "AND subject_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)) " +
        "ORDER BY rowid",
      JSON.stringify(commentIds),
    )
    .toArray()) {
    const id = Number(r.id);
    const list = out.get(id) ?? [];
    list.push({
      accountId: r.accountId,
      heard: r.at === null ? null : { at: r.at, session: r.session },
    });
    out.set(id, list);
  }
  return out;
}

/** `comments` with the agents each mentions and when each heard it: one query for them all. */
function withMentioned<T extends Issues.CommentVal>(
  sql: SqlStorage,
  comments: readonly T[],
): T[] {
  const heard = selectMentionsHeard(
    sql,
    comments.map((c) => c.commentId),
  );
  return comments.map((c) => {
    const mentioned = heard.get(c.commentId);
    return mentioned === undefined ? c : { ...c, mentioned };
  });
}

/** An issue's page with the agents each of its timeline's comments mentions, and when each heard it. */
function withMentionedPage<
  P extends { readonly timeline: Issues.TimelineWindow },
>(sql: SqlStorage, page: P): P {
  const t = page.timeline;
  const all = [...t.head, ...(t.middle?.items ?? []), ...t.tail];
  const heard = selectMentionsHeard(
    sql,
    all.flatMap((i) => (i.kind === "comment" ? [i.comment.commentId] : [])),
  );
  if (heard.size === 0) return page;
  const items = (list: readonly Issues.TimelineItem[]) =>
    list.map((i): Issues.TimelineItem => {
      if (i.kind !== "comment") return i;
      const mentioned = heard.get(i.comment.commentId);
      return mentioned === undefined
        ? i
        : { kind: "comment", comment: { ...i.comment, mentioned } };
    });
  return {
    ...page,
    timeline: {
      ...t,
      head: items(t.head),
      middle:
        t.middle === null
          ? null
          : { ...t.middle, items: items(t.middle.items) },
      tail: items(t.tail),
    },
  };
}

export type { LabelOrder, MentionHeard };
export {
  KEPT_FOR_GOOD,
  selectFilePaths,
  insertMentioned,
  selectEverSubscribed,
  selectSubscribedOf,
  insertMentionsHeard,
  withMentioned,
  withMentionedPage,
  selectMentionsHeard,
  selectRepoComments,
  countRepoComments,
  selectHeadlines,
  selectTitles,
  selectOpenTitles,
  putClosing,
  selectClosing,
  startClosing,
  pageClosing,
  partClosing,
  failClosing,
  deleteClosing,
  closedByCommit,
  referencedByCommit,
  issuesMigrations as migrations,
  armSweep,
  setSweepDue,
  selectNextSweepDue,
  VERSIONS_TABLE,
  decodeCursor,
  encodeCursor,
  noReactions,
  allocateNumber,
  selectFileNumber,
  selectFilePath,
  selectFileNumbers,
  moveFileNumber,
  insertIssue as insert,
  updateIssue as update,
  selectCommentBodies,
  selectIssueRow as selectRow,
  selectSubKeys,
  selectDependenciesAway,
  selectDependencyAway,
  insertDependencyAway,
  deleteDependencyAway,
  setDependencyAwayOpen,
  hasDependenciesAway,
  selectOtherOwnersAway,
  sameKey,
  selectIssuesByNumber,
  selectParentElsewhere,
  setParentElsewhere,
  hasSubElsewhere,
  insertSubElsewhere,
  deleteSubElsewhere,
  crossesAbove,
  crossesBelow,
  selectBelow,
  selectFamily,
  hasDependency,
  blocksThrough,
  insertDependency,
  deleteDependency,
  selectBlockedNumbers,
  selectDependencies,
  selectDependencyIssues,
  selectTypesReadAt,
  anyTyped,
  holdTypes,
  selectHeldType,
  selectHeldTypes,
  setType,
  selectAncestry,
  selectSubDepth,
  setParent,
  orderSubKeys,
  touchIssue,
  selectOpenAssignedTo,
  selectOpenPullsWithout,
  selectIssue as select,
  selectIssues as list,
  selectIssuePlaces as listPlaces,
  selectLabelByName,
  selectLabelRow,
  selectLabels,
  insertLabel,
  updateLabel,
  markLabelDeleted,
  touchIssuesWith,
  selectIssueLabels,
  insertIssueLabel,
  deleteIssueLabel,
  purgeLabels,
  selectMilestone,
  selectMilestoneRow,
  selectMilestoneByTitle,
  selectMilestones,
  insertMilestone,
  updateMilestone,
  markMilestoneDeleted,
  purgeMilestones,
  selectAssignees,
  insertAssignee,
  selectSubscribedBy,
  selectSubscribers,
  selectSubscription,
  selectUnsubscribed,
  subscribe,
  watchIssue,
  selectAssigned,
  deleteAssignee,
  insertMentions,
  insertComment,
  selectCommentRow,
  selectComment,
  selectKeptComment,
  selectComments,
  selectLastComments,
  updateCommentBody,
  markCommentDeleted,
  purgeComments,
  selectLastCommentAt,
  selectAuthorHistory,
  selectCommenters,
  selectParticipants,
  selectReactionCounts,
  selectReactions,
  insertReaction,
  deleteReaction,
  insertEvent,
  hasCrossReference,
  selectCrossReferenceText,
  selectEvents,
  selectEvent,
  selectOwnReactions,
  selectReacted,
  selectTimeline,
  selectTimelineWindow,
  selectLabelPicker,
  selectMilestonePicker,
  countStates,
  countOpenPulls,
  selectLinkFacts,
  selectTexts,
  sentenceFrom,
  fromLabelRow,
  fromMilestoneRow,
};
