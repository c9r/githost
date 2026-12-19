// Activity's events on repo's merged reads (GET /reads/events): every repository the viewer
// reads, newest first a page at a time, or the tail since a page, shaped as the GitEvent rows the
// feed draws (lib/feed.ts, lib/feedrows.ts, islands/ActivityFeed.tsx). Each event's actor and
// repository are named from the directory; an agent's push says whom it acts for, from its owner.
//
// A comment's or review's opening words come as its payload's excerpt, a merge's method and base
// as its own fields. Why a ref moved isn't carried (feed-payloads): a push reads as a push, a pull
// request's own ref as its bookkeeping, and a merge's move of its base as the merge's (eventRows).
//
// Bounds, in subrequests: eventsPage 3 (the merged reads' root, the people it names, the
// repositories), 1 when the page is empty.

import * as ReadsClient from "@githost/repo/reads";
import { bypassParts } from "@githost/repo/merge-bypass";
import type * as Issues from "@githost/repo/issues";
import type { GitEvent, LogEntry } from "../api";
import { people, type People } from "../repo/collab";
import { namedOf, repoNames, type RepoNames } from "../reviews/read";
import type { Services } from "../services/request";

export type MergedEvent = ReadsClient.EventsAnswer["events"][number];

/** A page of events, oldest first as the feed takes them, and where the next reads resume. */
export interface EventsPage {
  readonly events: GitEvent[];
  /** The next page, older; null on the last, and always for the tail. */
  readonly older: string | null;
  /** Where the tail resumes; null when a source didn't answer (ask again from the same place). */
  readonly tail: string | null;
  /** Owners' feeds the merged reads left out, past their 16 sources: their events aren't here. */
  readonly omitted: number;
}

export interface EventsAsk {
  readonly cursor: string | null;
  readonly after: string | null;
  readonly wait: number;
  readonly limit: number;
  /** One account's events only (an agent's page); absent or null: everyone's. */
  readonly actorId?: number | null | undefined;
}

/** The kinds Activity shows; the rest of the feed (labels, CI, releases) it leaves out. */
export const SHOWN_KINDS: ReadonlySet<string> = new Set([
  "refs.pushed",
  "pulls.opened",
  "pulls.synchronized",
  "pulls.closed",
  "pulls.reopened",
  "pulls.merged",
  "pulls.review_submitted",
  "pulls.review_comment_created",
  "issues.comment_created",
]);

/** The merged reads' answer: one call. */
export function readEvents(
  s: Services,
  ask: EventsAsk,
): Promise<ReadsClient.EventsAnswer> {
  return s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads events");
    return ReadsClient.events(reads, {
      cursor: ask.cursor,
      after: ask.after,
      wait: ask.wait,
      limit: ask.limit,
      repoId: null,
      actorId: ask.actorId ?? null,
    });
  });
}

/** The events of an answer Activity shows, oldest first (the tail answers so; a page newest first). */
export function shownEvents(
  answer: ReadsClient.EventsAnswer,
  ask: EventsAsk,
): MergedEvent[] {
  const ordered =
    ask.after === null ? [...answer.events].reverse() : [...answer.events];
  return ordered.filter((e) => SHOWN_KINDS.has(e.kind) && e.actorId !== null);
}

/** The accounts events name: their actors. */
export const eventIds = (events: readonly MergedEvent[]): number[] =>
  events.flatMap((e) => (e.actorId === null ? [] : [e.actorId]));

/** Events as feed rows; one whose repository the directory no longer has is left out. */
export function eventRows(
  events: readonly MergedEvent[],
  who: People,
  repo: RepoNames,
): GitEvent[] {
  const rows = events.flatMap((e) => {
    const r = repo(e.repoId);
    if (r === undefined || e.actorId === null) return [];
    const shown = gitEvent(e, r, who, e.actorId);
    return shown === null ? [] : [shown];
  });
  // A merge moves its base to the merge's commit: that push is the merge's (lib/feedrows.ts folds
  // it into the merged row), when both are in the rows read together.
  const merges = new Set(
    rows.flatMap((e) =>
      e.type === "pull_request" &&
      e.merged === true &&
      e.merge_commit_sha !== undefined
        ? [`${e.repo}@${e.merge_commit_sha}`]
        : [],
    ),
  );
  return rows.map((e) =>
    e.type === "ref.updated" &&
    e.reason === "push" &&
    merges.has(`${e.repo}@${e.new}`)
      ? { ...e, reason: "merge" }
      : e,
  );
}

/** Merged events as the feed draws them, oldest first. */
export async function eventsPage(
  s: Services,
  ask: EventsAsk,
): Promise<EventsPage> {
  const answer = await readEvents(s, ask);
  const kept = shownEvents(answer, ask);
  const page = {
    older: answer.cursor,
    tail: answer.tail,
    omitted: answer.omitted ?? 0,
  };
  if (kept.length === 0) return { events: [], ...page };
  const [who, repo] = await Promise.all([
    people(s, eventIds(kept)),
    repoNames(
      s,
      kept.map((e) => e.repoId),
    ),
  ]);
  return { events: eventRows(kept, who, repo), ...page };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) ? v : null;

/**
 * A comment's or review's opening words, as repo's payload carries them (`excerpt: {text,
 * truncated}`, at most 280 characters): an ellipsis says the body went on. None: null.
 */
function bodyOf(v: unknown): string | null {
  if (typeof v !== "object" || v === null || !("text" in v)) return null;
  const text = str(v.text);
  if (text === null || text === "") return null;
  if (!("truncated" in v) || v.truncated !== true) return text;
  // Cut mid-way: a code fence or emphasis left open is closed, so the quote's formatting (lib/
  // feedrows.ts excerpt) ends where the cut did and the ellipsis still shows.
  const fence = "```";
  const fences = text.split(fence).length - 1;
  const fenced = fences % 2 === 1 ? `${text}\n${fence}` : text;
  const bold = fenced.split("**").length - 1;
  const closed = bold % 2 === 1 ? `${fenced}**` : fenced;
  return `${closed}…`;
}

/** A pull request's own ref, as the feed folds it into opening or revising the pull. */
const PULL_REF = /^refs\/(?:reviews\/\d+|pull\/\d+\/head)$/;

/** The ref log's reasons a payload may name (Refs.Write's reason). */
const REASONS: ReadonlySet<string> = new Set<LogEntry["reason"]>([
  "push",
  "merge",
  "pull_request",
  "review",
  "release",
  "fork",
  "suggestion",
  "bypass",
  "restore",
  "expired",
]);

const isReason = (v: unknown): v is LogEntry["reason"] =>
  typeof v === "string" && REASONS.has(v);

/** One merged event as a feed row, or null when its payload doesn't say enough to draw it. */
export function gitEvent(
  e: MergedEvent,
  repo: string,
  who: People,
  actorId: number,
): GitEvent | null {
  const actor = namedOf(who(actorId));
  const base = {
    id: `${e.tenantId}:${e.seq}`,
    // Paging goes by the page's cursor, not an event's.
    cursor: "",
    at: e.at,
    repo,
    agent: actor.name,
    kind: actor.kind,
  };
  const p = e.payload;
  if (e.kind === "refs.pushed") {
    const ref = str(p.ref);
    const old = str(p.old);
    const now = str(p.new);
    // Null is the feed's: commits taken back, for a reader who can't write there.
    if (ref === null || p.old === undefined || p.new === undefined) return null;
    return {
      ...base,
      type: "ref.updated",
      ref,
      old,
      new: now,
      // Why it moved, as the ref log says it; a pull request's own ref is its bookkeeping.
      reason: PULL_REF.test(ref)
        ? "review"
        : isReason(p.reason)
          ? p.reason
          : "push",
      forced: p.forced === true,
      on_behalf_of:
        actor.forWhom === undefined ? null : { login: actor.forWhom },
      session: str(p.session),
    };
  }
  const number =
    e.kind === "issues.comment_created"
      ? num(p.issue)
      : e.kind === "pulls.review_submitted" ||
          e.kind === "pulls.review_comment_created"
        ? num(p.pull)
        : num(e.subject === null ? null : Number(e.subject.id));
  if (number === null) return null;
  const about = { number, title: e.title ?? "", pull: true };
  switch (e.kind) {
    case "pulls.opened":
      return { ...base, ...about, type: "pull_request", action: "opened" };
    case "pulls.synchronized":
      return {
        ...base,
        ...about,
        type: "pull_request",
        action: "synchronize",
        revision: num(p.revision) ?? 0,
      };
    case "pulls.closed":
      return { ...base, ...about, type: "pull_request", action: "closed" };
    case "pulls.reopened":
      return { ...base, ...about, type: "pull_request", action: "reopened" };
    case "pulls.merged": {
      const oid = str(p.commitOid);
      const method = str(p.method);
      const baseRef = str(p.baseRef);
      const bypass = p.bypass as Issues.Bypass | undefined;
      return {
        ...base,
        ...about,
        type: "pull_request",
        action: "closed",
        merged: true,
        ...(oid === null ? {} : { merge_commit_sha: oid }),
        ...(method === null ? {} : { merge_method: method }),
        ...(bypass === undefined
          ? {}
          : {
              bypassed: bypassParts(bypass).map((x) => x.replaceAll("`", "")),
            }),
        ...(baseRef === null
          ? {}
          : { pull_request: { base: { ref: baseRef } } }),
      };
    }
    case "pulls.review_submitted": {
      const state = str(p.state);
      if (
        state !== "APPROVED" &&
        state !== "CHANGES_REQUESTED" &&
        state !== "COMMENTED"
      )
        return null;
      return {
        ...base,
        ...about,
        type: "pull_request_review",
        action: "submitted",
        state,
        body: bodyOf(p.excerpt),
      };
    }
    case "pulls.review_comment_created":
      return {
        ...base,
        ...about,
        type: "pull_request_review_comment",
        action: "created",
        path: str(p.path),
        line: num(p.line),
        body: bodyOf(p.excerpt),
      };
    case "issues.comment_created":
      return {
        ...base,
        ...about,
        pull: p.isPull === true,
        type: "issue_comment",
        action: "created",
        body: bodyOf(p.excerpt),
      };
    default:
      return null;
  }
}
