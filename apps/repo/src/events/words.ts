// The words behind an event. An event names what it's about and never keeps what someone wrote: a
// copy in the log would outlive the text, so a secret posted and deleted, or edited away, would stay
// readable by anyone who reads the repository. What needs the words finds them here, in rows that
// follow the text:
// - the Tenant's feed shows a comment's or review's opening words (`written`). It keeps them on the
//   one event that posted it, and an edit, a delete or a restore changes that row (feed/reworded).
// - a webhook for an edit says what it replaced (`replacedBody`), from the version the edit kept,
//   which only its author and those who may change the text can read.
// Two things stay in an event because nobody can take them back where they're shown either: a title
// (a rename shows the old one on the timeline, as on GitHub) and the message a review is dismissed with.
import type { SqlStorage } from "@cloudflare/workers-types";
import { listVersions, readVersion } from "@githost/lib/versions";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { excerptOf, passagesOf, type Excerpt } from "./excerpt.ts";
import type * as Events from "./events.ts";

/** A comment's or review's opening words, and who wrote it: whose activity shows them too. */
interface Written {
  readonly author: Repo.Actor;
  /** When it was posted. */
  readonly at: number;
  readonly excerpt: Excerpt;
  /** Its paragraphs that @mention someone (excerpt.ts `passagesOf`). */
  readonly passages: readonly string[];
}

type Wrote = "posted" | "changed";

/** The events that post a comment or review, and those that change its words afterwards. */
const WROTE: { readonly [type: string]: Wrote } = {
  "issues.comment_created": "posted",
  "issues.comment_edited": "changed",
  "issues.comment_deleted": "changed",
  "issues.comment_restored": "changed",
  "pulls.review_comment_created": "posted",
  "pulls.review_comment_edited": "changed",
  "pulls.review_comment_deleted": "changed",
  "pulls.review_comment_restored": "changed",
  "pulls.review_submitted": "posted",
  "pulls.review_edited": "changed",
  "pulls.review_restored": "changed",
};

/** What `event` did to its subject's words: posted them, changed them, or (null) neither. */
function wrote(event: Pick<Events.Def, "type">): Wrote | null {
  return WROTE[event.type] ?? null;
}

const wordsOf = (row: {
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly body: string;
  readonly createdAt?: number;
  readonly submittedAt?: number;
  readonly deletedAt?: number | null;
}): Written => ({
  at: row.createdAt ?? row.submittedAt ?? 0,
  author: { accountId: row.authorId, ownerId: row.authorOwnerId },
  // A deleted comment says nothing, whatever its tombstone keeps for a restore.
  excerpt: excerptOf((row.deletedAt ?? null) === null ? row.body : ""),
  passages: (row.deletedAt ?? null) === null ? passagesOf(row.body) : [],
});

/** The words of `event`'s comment or review as they stand: one row by key. Undefined: it has none. */
function written(
  sql: SqlStorage,
  event: Pick<Events.Def, "subject" | "payload">,
): Written | undefined {
  const row = rowOf(sql, event);
  return row === undefined ? undefined : wordsOf(row);
}

function rowOf(
  sql: SqlStorage,
  event: Pick<Events.Def, "subject" | "payload">,
) {
  const id = Number(event.subject.id);
  return event.subject.kind === "issue-comment"
    ? IssuesSql.selectCommentRow(sql, id)
    : event.subject.kind === "review-comment"
      ? PullsSql.selectReviewCommentRow(sql, id)
      : event.subject.kind === "review"
        ? PullsSql.selectReviewRow(sql, Number(event.payload.pull), id)
        : undefined;
}

/** The whole text of `event`'s comment or review as it stands; undefined when it's gone or deleted. */
function currentBody(
  sql: SqlStorage,
  event: Pick<Events.Def, "subject" | "payload">,
): string | undefined {
  const row = rowOf(sql, event);
  return row === undefined || ("deletedAt" in row && row.deletedAt !== null)
    ? undefined
    : row.body;
}

/** Where an edit of a subject's text keeps the version it replaced. */
function versionOf(
  subject: Events.Subject,
): { readonly table: string; readonly thing: string } | undefined {
  switch (subject.kind) {
    case "issue":
    case "pull":
      return {
        table: IssuesSql.VERSIONS_TABLE,
        thing: "issue/" + subject.id + "/body",
      };
    case "issue-comment":
      return {
        table: IssuesSql.VERSIONS_TABLE,
        thing: "comment/" + subject.id,
      };
    case "review":
    case "review-comment":
      return {
        table: PullsSql.VERSIONS_TABLE,
        thing: subject.kind + "/" + subject.id,
      };
    default:
      return undefined;
  }
}

const fieldOf = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;

/**
 * The body an edit replaced: the version its `changes.body.version` names, while the restore window
 * keeps it. Undefined when the event changed no body, or the version is gone.
 */
function replacedBody(
  sql: SqlStorage,
  event: Pick<Events.Def, "subject" | "payload">,
): string | undefined {
  const version = fieldOf(fieldOf(event.payload.changes, "body"), "version");
  const at = versionOf(event.subject);
  if (typeof version !== "number" || at === undefined) return undefined;
  const kept = readVersion(sql, at.table, at.thing, version);
  if (kept === undefined) return undefined;
  const prior: unknown = JSON.parse(kept.prior);
  // A comment's version is its body; a review's is its state and body.
  const body = typeof prior === "string" ? prior : fieldOf(prior, "body");
  return typeof body === "string" ? body : undefined;
}

/** The text a comment or review had before the latest change to it, while the window keeps it. */
function priorBody(
  sql: SqlStorage,
  subject: Events.Subject,
): string | undefined {
  const at = versionOf(subject);
  if (at === undefined) return undefined;
  const version = listVersions(sql, at.table, at.thing, { limit: 1 })[0]
    ?.version;
  return version === undefined
    ? undefined
    : replacedBody(sql, {
        subject,
        payload: { changes: { body: { version } } },
      });
}

/** The teams a text names as `@owner/team`, lower case, once each, at most TEAMS_MAX. */
function teamsIn(text: string): string[] {
  const named = new Set(
    [...text.matchAll(/@[\w-]+\/([\w.-]+)/g)].map((m) =>
      (m[1] ?? "").toLowerCase().replace(/[._-]+$/, ""),
    ),
  );
  return [...named].filter((s) => s !== "").slice(0, TEAMS_MAX);
}

/** As many as one call to the organization expands (tenant/reach MAX_MENTION_TEAMS). */
const TEAMS_MAX = 10;

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A stored payload (an event's, or a timeline item's) without the words one written before this
 * kept: an export made then is restored without them.
 */
function withoutWords(payload: unknown): unknown {
  if (!isObject(payload)) return payload;
  const {
    excerpt: _,
    note: __,
    sentence: ___,
    sourceSentence: ____,
    ...rest
  } = payload;
  const { changes, chain } = rest;
  return {
    ...rest,
    ...(isObject(changes) && isObject(changes.body)
      ? {
          changes: {
            ...changes,
            body:
              typeof changes.body.version === "number"
                ? { version: changes.body.version }
                : {},
          },
        }
      : {}),
    ...(Array.isArray(chain)
      ? {
          chain: chain.map((hop: unknown) =>
            isObject(hop) ? { from: hop.from, to: hop.to } : hop,
          ),
        }
      : {}),
  };
}

/**
 * A feed event's payload as a Tenant or an agent's home takes it in, without the sentence a
 * cross-reference sent by a Repo from before it stopped (a deploy's overlap, a queue that waited).
 */
function withoutSentence(
  payload: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const { sentence: _, ...rest } = payload;
  return rest;
}

export type { Written };
export {
  currentBody,
  priorBody,
  replacedBody,
  teamsIn,
  withoutSentence,
  withoutWords,
  written,
  wrote,
};
