// GitHub's webhook payloads for the conversation: `issue_comment` carries `comment` and `issue`,
// `pull_request_review_comment` carries `comment` and `pull_request`, shaped exactly as the REST
// API shapes them (issues/shape.ts, pulls/shape.ts). Built in the Repo DO when a delivery is
// prepared, from its own SQL: no subrequests, and nothing larger rides the events queue.
//
// The comment's body is the event's (what it said when it was written or edited); the rest is the
// comment, issue or pull request as it is when the delivery is prepared. A deleted comment is gone
// from the table, so its event keeps the row (`removed`).

import type { SqlStorage } from "@cloudflare/workers-types";
import { repoHtmlUrl } from "../accounts/names";
import type { RepoEvent } from "../events/emit";
import { commentJson, issueJson } from "../issues/shape";
import { type CommentData, commentById, getIssue } from "../issues/store";
import { pullJson, reviewCommentJson } from "../pulls/shape";
import { getPull } from "../pulls/store";

export const CONVERSATION_EVENTS = new Set([
  "issue_comment",
  "pull_request_review_comment",
]);

/**
 * `{action, changes?, comment, issue | pull_request}` for a conversation event, or null when the
 * subject is gone (the generic body is sent then, as before).
 */
export function conversationPayload(
  sql: SqlStorage,
  ev: RepoEvent,
  handle: string,
  owner: string,
  name: string,
  origin: string,
): Record<string, unknown> | null {
  const p = ev.payload as {
    comment?: number;
    number?: number;
    body?: string;
    changes?: unknown;
    removed?: CommentData;
  };
  if (typeof p.comment !== "number" || typeof p.number !== "number")
    return null;
  // Node ids carry the repository's id: a DO from before stored ids sends the event's own payload.
  if (ev.repo.id === undefined) return null;
  const enc = encodeURIComponent;
  const c = {
    origin,
    apiBase: `${origin}/api/v3/repos/${enc(owner)}/${enc(name)}`,
    htmlBase: repoHtmlUrl(origin, { owner, name }),
    repo: handle,
    node: { id: ev.repo.id, owner, name },
  };
  const row = commentById(sql, p.comment) ?? p.removed;
  if (row === undefined) return null;
  const comment = {
    ...row,
    body: typeof p.body === "string" ? p.body : row.body,
  };
  const head = {
    ...(ev.action !== null ? { action: ev.action } : {}),
    ...(p.changes !== undefined ? { changes: p.changes } : {}),
  };
  if (ev.type === "pull_request_review_comment") {
    const pull = getPull(sql, p.number);
    return pull === undefined
      ? null
      : {
          ...head,
          comment: reviewCommentJson(c, comment),
          pull_request: pullJson(c, pull),
        };
  }
  const issue = getIssue(sql, p.number);
  return issue === undefined
    ? null
    : { ...head, comment: commentJson(c, comment), issue: issueJson(c, issue) };
}
