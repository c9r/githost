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
import { readVersion } from "@githost/lib/versions";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { excerptOf, passagesOf, type Excerpt } from "./excerpt.ts";
import type * as Events from "./events.ts";

/** A comment's or review's opening words, and who wrote it: whose activity shows them too. */
interface Written {
  readonly author: Repo.Actor;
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
  readonly deletedAt?: number | null;
}): Written => ({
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
  const id = Number(event.subject.id);
  const row =
    event.subject.kind === "issue-comment"
      ? IssuesSql.selectCommentRow(sql, id)
      : event.subject.kind === "review-comment"
        ? PullsSql.selectReviewCommentRow(sql, id)
        : event.subject.kind === "review"
          ? PullsSql.selectReviewRow(sql, Number(event.payload.pull), id)
          : undefined;
  return row === undefined ? undefined : wordsOf(row);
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
export { withoutSentence, replacedBody, withoutWords, written, wrote };
