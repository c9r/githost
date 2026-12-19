// The pulls aspect's endpoint handlers, on PULLS_ROUTES, in issues-http.ts's shape: the router
// matches the table, can() runs once with the token action, and one op runs. A pull's title, body,
// labels and conversation are its issue part's, served by the issues routes.
import * as CiSql from "../ci/ci-sql.ts";
import * as ForksCopy from "../forks/forks-copy.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import type { Routing } from "@githost/lib/routing";
import { listVersions } from "@githost/lib/versions";
import type { Env } from "../cloudflare.ts";
import {
  DEFAULT_LIMIT,
  json,
  mustReach,
  noContent,
  openedOf,
  readBody,
  writer,
  writerOrJob,
} from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { MAX_MENTION_TEAMS } from "../tenant/reach/reach.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Issues from "../issues/issues.ts";
import { actingOf, readerOf } from "../repo/acting.ts";
import {
  allows,
  type Answer as CanAnswer,
  callerOf,
  can,
  sameCaller,
} from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as NotifyTeams from "../notify/notify-teams.ts";
import * as MergeArranged from "../merge-queue/merge-arranged.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as Path from "../merge-queue/merge-queue-path.ts";
import * as PullsChecks from "./pulls-checks.ts";
import { withHunks } from "./pulls-hunks.ts";
import * as PullsOps from "./pulls-ops.ts";
import * as PullsParse from "./pulls-parse.ts";
import { PULLS_ROUTES } from "./pulls-routes.ts";
import * as PullsSql from "./pulls-sql.ts";
import * as PullsSuggest from "./pulls-suggest.ts";
import * as Pulls from "./pulls.ts";

/** Branches one heads read names, and the pulls it answers, at most. */
const HEADS_PAGE = 100;

/** How many pulls a commit page lists. */
const COMMIT_PULLS = 100;

function notFound(message: string): never {
  throw new HttpError({ status: 404, type: "not-found", message });
}

/**
 * A review submitted directly answers its reviewer's open review decisions (decisions-ops), in the
 * review's transaction.
 */
function settled(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  review: Pulls.ReviewVal,
  now: number,
): void {
  const s = review.state;
  if (s === "APPROVED" || s === "CHANGES_REQUESTED")
    DecisionsOps.settleBy(access, acting, review.pull, s, now);
}

/** `?order=`: asc, the default, or desc (newest first); 400 for another. */
function orderOf(url: URL): Pulls.PageOrder {
  const v = url.searchParams.get("order");
  if (v === null || v === "asc") return "asc";
  if (v === "desc") return "desc";
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "order must be asc or desc",
  });
}

/** The teams a review mentions in its summary or any comment, the first MAX_MENTION_TEAMS. */
function teamsOfReview(review: Pulls.ReviewCreate): readonly string[] {
  return [
    ...new Set(
      [review, ...(review.comments ?? [])].flatMap(
        (t) => t.mentionedTeams ?? [],
      ),
    ),
  ].slice(0, MAX_MENTION_TEAMS);
}

/**
 * Who may give a review: a verdict (approve or request changes) needs `pulls:review` on the pull's
 * base branch, so a ref-scoped caller decides nothing outside its refs (main's gate,
 * pulls/routes.ts). A review that only comments, or one still pending, is open to whoever may
 * comment on the pull (`pulls:write`, a reader), as GitHub's is: it decides nothing.
 */
async function reviewer(
  access: Repo.ContextAccess,
  number: number,
  event: Pulls.ReviewVerdict | undefined,
): Promise<{
  readonly acting: Issues.Acting;
  /**
   * The reviewer's teams in the organization that owns the repository, as can() was answered just
   * now: an approval keeps them, and meets a code-owner set that names one (docs/api/pulls.md "Code
   * owners"). Empty for anything but a verdict.
   */
  readonly teams: readonly number[];
}> {
  // A CI job comments, and never approves or asks for changes: its own change would pass its own gate.
  if (event === "COMMENT")
    return { acting: await writerOrJob(access, "pulls:write"), teams: [] };
  if (event !== "APPROVE" && event !== "REQUEST_CHANGES")
    return { acting: await writer(access, "pulls:write"), teams: [] };
  const ref = "refs/heads/" + PullsOps.mustPull(access, number).base.ref;
  const answer = await can(access, "pulls:review", { ref });
  return { acting: actingOf(access, answer), teams: answer.teams };
}

/** A fork's branch as the head lent it: 422 when it has none, 409 when it moved off the oid given. */
function forkHead(
  asked: Pulls.BranchAsked,
  tip: Repo.Oid | null,
): Pulls.BranchAsked {
  if (tip === null)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "head branch " + asked.ref + " doesn't exist",
    });
  if (asked.oid !== undefined && asked.oid !== tip)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "head " + asked.ref + " moved: it's at " + tip + " now",
    });
  return { ...asked, oid: tip };
}

/** GET /pulls/:n/view's `checks_cursor` (a rollup's `next`): null when absent, 400 for another. */
function viewChecksCursor(url: URL): CiSql.RollupCursor | null {
  const v = url.searchParams.get("checks_cursor");
  if (v === null || v === "") return null;
  return (
    CiSql.parseRollupCursor(v) ??
    Parse.contract("checks_cursor must be c:<name> or s:<context>")
  );
}

/**
 * Whether the caller reads checks here: false for a refusal (403, or 404 for a token scoped away),
 * any other error thrown on.
 */
async function readsChecks(access: Repo.ContextAccess): Promise<boolean> {
  try {
    await allows(access, "checks:read");
    return true;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return false;
    throw error;
  }
}

/** GET /pulls/:n/view's answer for `stored`, read after pulls:read was allowed. */
async function pullView(
  access: Repo.ContextAccess,
  stored: Pulls.Stored,
  checksCursor: CiSql.RollupCursor | null,
): Promise<Pulls.View> {
  const checks = await readsChecks(access);
  const { sql, entity } = access.context;
  const repoId = entity.repoId;
  const number = stored.number;
  return {
    pull: MergeQueueOps.pullVal(access, stored),
    reviews: PullsSql.selectReviews(sql, repoId, number, 0, Pulls.VIEW_PAGE),
    comments: IssuesSql.selectComments(sql, repoId, number, 0, Pulls.VIEW_PAGE),
    commentsLast: IssuesSql.selectLastComments(
      sql,
      repoId,
      number,
      Pulls.VIEW_PAGE,
    ),
    rollup: checks
      ? CiSql.selectRollup(
          sql,
          repoId,
          stored.head.oid,
          checksCursor,
          Pulls.VIEW_PAGE,
        )
      : null,
    required: PullsChecks.requiredContexts(sql, stored.base.ref),
    standing: MergeOps.standing(access, number),
  };
}

async function routePulls(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    PULLS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql, entity } = access.context;
  const repoId = entity.repoId;
  const now = Date.now();
  const number = (): number => Parse.numberParam(params, "number");
  const reviewId = (): number => Parse.numberParam(params, "reviewId");
  const commentId = (): number => Parse.numberParam(params, "commentId");
  const threadId = (): number => Parse.numberParam(params, "threadId");
  // A cause and what it re-arms in the merge aspect commit together (savepoints nest).
  const tx = <T>(fn: () => T): T => access.context.storage.transactionSync(fn);

  switch (route.method + " " + route.path) {
    case "GET /pulls": {
      await allows(access, "pulls:read");
      const query = PullsParse.parsePullQuery(url, repoId);
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      if (query.status === true && limit > Pulls.MAX_STATUS)
        return Parse.contract(
          "status answers at most " +
            String(Pulls.MAX_STATUS) +
            " pulls a page",
        );
      const page = PullsSql.list(sql, repoId, query, limit, skipParam(url));
      const queued = MergeQueueOps.listedEntries(
        access,
        page.items.map((p) => p.issue.number),
      );
      const checks = (await readsChecks(access))
        ? PullsChecks.listedChecks(
            sql,
            page.items.map((p) => ({
              baseRef: p.base.ref,
              headOid: p.head.oid,
            })),
          )
        : null;
      const status =
        query.status === true
          ? MergeOps.listedStatus(access, page.items, checks !== null)
          : null;
      const listed: Issues.List<Pulls.Listed> = {
        ...page,
        items: page.items.map((p, i) => ({
          ...p,
          queue: queued.get(p.issue.number) ?? null,
          checks: checks?.[i] ?? null,
          ...(status === null ? {} : { status: status[i] }),
        })),
      };
      return json(listed);
    }
    case "GET /pulls/heads": {
      await allows(access, "pulls:read");
      const raw = url.searchParams.get("refs") ?? "";
      const refs = [...new Set(raw.split(",").filter((r) => r !== ""))];
      if (refs.length > HEADS_PAGE)
        return Parse.contract(
          "refs names at most " + String(HEADS_PAGE) + " branches",
        );
      return json({
        items: PullsSql.selectOpenPullsForHeads(sql, repoId, refs, HEADS_PAGE),
      });
    }
    case "POST /pulls": {
      const parsed = PullsParse.parsePullOpen(await readBody(request));
      const acting = await writerOrJob(access, "pulls:write");
      // A head in another repository must be in this one's fork network, readable by the author,
      // and its branch there must exist at the oid given (main's check): the head says so (1).
      const asked = parsed.create.head;
      const head =
        asked.repoId === repoId
          ? asked
          : forkHead(
              asked,
              (
                await ForksOps.headKeys(
                  access.context,
                  asked.repoId,
                  asked.ref,
                  // The caller's claims go with the loan when they're the author's own.
                  acting.act,
                  sameCaller(callerOf(access), acting.actor),
                )
              ).tip ?? null,
            );
      const open = {
        ...parsed,
        create: { ...parsed.create, head },
        teamMentions: await NotifyTeams.expand(
          access.context,
          parsed.teams,
          acting.actor.accountId,
        ),
      };
      // The pull and its compute in one transaction: a compute is never lost to a failure between.
      const pull = tx(() => {
        const p = PullsOps.openPull(access, acting, open, now);
        MergeOps.opened(access, p.number, p.base.ref, now);
        // A fork's head is stored here next, so the pull outlives its author's access to the fork.
        ForksCopy.askCopy(access.context, p.number, now);
        return p;
      });
      return json(pull, 201);
    }
    case "GET /pulls/:number(\\d+)": {
      await allows(access, "pulls:read");
      await MergeArranged.settlePull(
        access,
        MergeQueuePath.domainPath,
        number(),
      );
      return json(
        MergeQueueOps.pullVal(access, PullsOps.mustPull(access, number())),
      );
    }
    case "GET /pulls/:number(\\d+)/view": {
      await allows(access, "pulls:read");
      const checksCursor = viewChecksCursor(url);
      await MergeArranged.settlePull(
        access,
        MergeQueuePath.domainPath,
        number(),
      );
      return json(
        await pullView(
          access,
          PullsOps.mustPull(access, number()),
          checksCursor,
        ),
      );
    }
    case "GET /pulls/:number(\\d+)/page": {
      const answer = await can(access, "pulls:read");
      await MergeArranged.settlePull(
        access,
        MergeQueuePath.domainPath,
        number(),
      );
      return json(
        IssuesOps.withholdPage(
          access,
          answer.withheld,
          PullsOps.readPullPage(access, readerOf(access, answer), number(), {
            // Checked here (400), read again by the window.
            timelineAfter:
              Parse.timelineCursor(url, "timeline_after") === undefined
                ? undefined
                : (url.searchParams.get("timeline_after") ?? undefined),
            timelineFrom: Parse.queryInt(url, "timeline_from"),
          }),
        ),
      );
    }
    case "PATCH /pulls/:number(\\d+)": {
      const { patch, mentions, teams } = PullsParse.parsePullPatch(
        await readBody(request),
      );
      const acting = await writerOrJob(access, "pulls:write");
      const teamMentions = await NotifyTeams.expand(
        access.context,
        NotifyTeams.newlyMentioned(
          patch.body === undefined ? [] : teams,
          IssuesSql.selectRow(sql, number())?.body ?? "",
        ),
        acting.actor.accountId,
      );
      const edited = tx(() => {
        const before = PullsSql.selectRow(sql, number())?.baseRef;
        const e = PullsOps.editPull(
          access,
          acting,
          {
            number: number(),
            patch,
            mentions,
            teamMentions,
          },
          now,
        );
        // Closing, a draft or a new base: auto-merge and the queue follow (merge-queue-ops).
        MergeQueueOps.pullEdited(
          access,
          Path.domainPath,
          e.number,
          {
            state: patch.state,
            draft: patch.draft,
            baseBy: e.base.ref === before ? undefined : acting.actor.accountId,
          },
          e.base.ref,
          now,
        );
        if (patch.state === "open")
          ForksCopy.askCopy(access.context, e.number, now);
        // Closed: its open decisions are withdrawn (decisions-ops).
        if (patch.state === "closed")
          DecisionsOps.withdraw(access, acting, e.number, null, now);
        return e;
      });
      return json(edited);
    }
    case "POST /pulls/:number(\\d+)/requested_reviewers":
    case "DELETE /pulls/:number(\\d+)/requested_reviewers": {
      const { accounts, teams } = PullsParse.parseReviewers(
        await readBody(request),
      );
      const acting = await writerOrJob(access, "pulls:write");
      const mode = route.method === "POST" ? "add" : "remove";
      if (mode === "add")
        await mustReach(access, "reviewers", accounts, "reviewers");
      return json(
        tx(() => {
          const p = PullsOps.requestReviewers(
            access,
            acting,
            { number: number(), accounts, teams, mode },
            now,
          );
          // Each account asked is asked a review decision; each removed has theirs taken back.
          for (const a of accounts)
            if (mode === "add")
              DecisionsOps.askReview(access, acting, number(), a, now);
            else DecisionsOps.withdraw(access, acting, number(), a, now);
          return p;
        }),
      );
    }
    case "GET /pulls/:number(\\d+)/reviews": {
      await allows(access, "pulls:read");
      PullsOps.mustPull(access, number());
      return json(
        PullsSql.selectReviews(
          sql,
          repoId,
          number(),
          Parse.queryAfter(url),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          orderOf(url),
          skipParam(url),
        ),
      );
    }
    case "POST /pulls/:number(\\d+)/reviews": {
      const asked = PullsParse.parseReview(await readBody(request));
      const { acting, teams } = await reviewer(access, number(), asked.event);
      // A pending review tells nobody yet: its mentions are asked when it's submitted. Before
      // the hunks, after which nothing may wait (withHunks).
      const teamMentions =
        asked.event === undefined
          ? NotifyTeams.NONE
          : await NotifyTeams.expand(
              access.context,
              teamsOfReview(asked),
              acting.actor.accountId,
            );
      const review = {
        ...asked,
        // The route resolves the reviewer's teams; a body's own say nothing.
        teams,
        comments: await withHunks(
          access,
          number(),
          asked.comments ?? [],
          asked.commitOid ?? null,
        ),
      };
      return json(
        tx(() => {
          const r = PullsOps.submitReview(
            access,
            acting,
            number(),
            review,
            now,
            [],
            teamMentions,
          );
          settled(access, acting, r, now);
          MergeOps.reconsider(access, number(), now);
          return r;
        }),
        201,
      );
    }
    case "GET /pulls/:number(\\d+)/reviews/pending": {
      const acting = await writer(access, "pulls:read");
      return json(
        PullsOps.pendingReview(access, acting, number()) ??
          notFound("no pending review"),
      );
    }
    case "POST /pulls/:number(\\d+)/reviews/pending/comments": {
      const asked = PullsParse.parsePendingComments(await readBody(request));
      // A pending review decides nothing until it's submitted (reviewer).
      const acting = await writer(access, "pulls:write");
      const review = PullsSql.selectPendingReview(
        sql,
        number(),
        acting.actor.accountId,
      );
      const comments =
        review === undefined
          ? asked.comments
          : await withHunks(access, number(), asked.comments, review.commitOid);
      PullsOps.addPendingComments(
        access,
        acting,
        number(),
        comments,
        asked.reviewId,
        now,
      );
      return json(
        PullsOps.pendingReview(access, acting, number()) ??
          notFound("no pending review"),
        201,
      );
    }
    case "PATCH /pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)":
    case "DELETE /pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)": {
      const text =
        request.method === "PATCH"
          ? Parse.parseText(await readBody(request))
          : null;
      // A pending review decides nothing until it's submitted (reviewer).
      const acting = await writer(access, "pulls:write");
      PullsOps.changePendingComment(
        access,
        acting,
        number(),
        commentId(),
        text,
        now,
      );
      return json(
        PullsOps.pendingReview(access, acting, number()) ??
          notFound("no pending review"),
      );
    }
    case "POST /pulls/:number(\\d+)/suggestions": {
      const b = Parse.record(await readBody(request));
      const asked = b["comments"];
      if (
        !Array.isArray(asked) ||
        !asked.every((x): x is number => Number.isSafeInteger(x) && x > 0)
      )
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "comments: a list of review comment ids",
        });
      const pull =
        PullsSql.selectRow(sql, number()) ??
        notFound("pull request " + String(number()) + " not found");
      // Who may: whoever may push to the head branch; for a proposal (refs/for), which has none,
      // its author or whoever may review into its base (main's applySuggestions).
      const answer =
        pull.topic === null
          ? await can(access, "contents:write", {
              ref: "refs/heads/" + pull.headRef,
            })
          : await proposalApplier(access, pull);
      return json(
        await PullsSuggest.applySuggestions(access, answer, number(), {
          ids: asked,
          message: Parse.optStr(b["commit_message"], "commit_message"),
        }),
        201,
      );
    }
    case "POST /pulls/:number(\\d+)/reviews/pending/events": {
      const { event, body, mentions, teams } = PullsParse.parseSubmit(
        await readBody(request),
      );
      const { acting, teams: reviewerTeams } = await reviewer(
        access,
        number(),
        event,
      );
      const teamMentions = await NotifyTeams.expand(
        access.context,
        teams,
        acting.actor.accountId,
      );
      return json(
        tx(() => {
          const r = PullsOps.submitPending(
            access,
            acting,
            number(),
            event,
            body,
            now,
            { mentions, teamMentions },
            reviewerTeams,
          );
          settled(access, acting, r, now);
          MergeOps.reconsider(access, number(), now);
          return r;
        }),
      );
    }
    case "DELETE /pulls/:number(\\d+)/reviews/pending": {
      // A pending review decides nothing until it's submitted (reviewer).
      const acting = await writer(access, "pulls:write");
      PullsOps.discardPending(access, acting, number(), now);
      return noContent();
    }
    case "GET /pulls/:number(\\d+)/reviews/:reviewId(\\d+)": {
      const answer = await can(access, "pulls:read");
      return json(
        PullsOps.review(
          access,
          readerOf(access, answer),
          number(),
          reviewId(),
        ) ?? notFound("review not found"),
      );
    }
    case "GET /pulls/:number(\\d+)/reviews/:reviewId(\\d+)/comments": {
      const answer = await can(access, "pulls:read");
      PullsOps.mustPull(access, number());
      // The caller's own pending review: its drafts, at most MAX_REVIEW_COMMENTS, in one page.
      const drafts = PullsOps.draftsOf(
        access,
        readerOf(access, answer),
        number(),
        reviewId(),
      );
      if (drafts !== undefined) return json({ items: drafts, next: null });
      return json(
        PullsSql.selectReviewCommentsOf(
          sql,
          repoId,
          number(),
          reviewId(),
          Parse.queryAfter(url),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
        ),
      );
    }
    case "PUT /pulls/:number(\\d+)/reviews/:reviewId(\\d+)": {
      const { body, bodyWas } = Parse.parseText(await readBody(request));
      // A pending review decides nothing until it's submitted (reviewer).
      const acting = await writer(access, "pulls:write");
      return json(
        PullsOps.editReview(
          access,
          acting,
          number(),
          reviewId(),
          body,
          now,
          bodyWas,
        ),
      );
    }
    case "PUT /pulls/:number(\\d+)/reviews/:reviewId(\\d+)/dismissals": {
      const message = PullsParse.parseDismissal(await readBody(request));
      // Dismissing undoes a verdict, so it's judged as one: pulls:review on the base, inside the
      // caller's ref scope (main's can(pulls:review, target)).
      const base = PullsOps.mustPull(access, number()).base.ref;
      const acting = actingOf(
        access,
        await can(access, "pulls:review", { ref: "refs/heads/" + base }),
      );
      return json(
        tx(() => {
          const r = PullsOps.dismissReview(
            access,
            acting,
            number(),
            reviewId(),
            message,
            now,
          );
          MergeOps.reconsider(access, number(), now);
          return r;
        }),
      );
    }
    case "GET /pulls/:number(\\d+)/comments": {
      await allows(access, "pulls:read");
      PullsOps.mustPull(access, number());
      return json(
        PullsSql.selectReviewComments(
          sql,
          repoId,
          number(),
          Parse.queryAfter(url),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
        ),
      );
    }
    case "POST /pulls/:number(\\d+)/comments": {
      const asked = PullsParse.parseLineComment(await readBody(request));
      const acting = await writerOrJob(access, "pulls:write");
      const teamMentions = await NotifyTeams.expand(
        access.context,
        asked.mentionedTeams ?? [],
        acting.actor.accountId,
      );
      const [comment = asked] = await withHunks(
        access,
        number(),
        [asked],
        null,
      );
      return json(
        PullsOps.commentOnLine(
          access,
          acting,
          number(),
          comment,
          now,
          teamMentions,
        ),
        201,
      );
    }
    case "GET /pulls/:number(\\d+)/threads": {
      await allows(access, "pulls:read");
      return json(
        PullsOps.threads(
          access,
          number(),
          Parse.queryAfter(url),
          Parse.queryLimit(url, Pulls.PAGE_THREADS),
          orderOf(url),
        ),
      );
    }
    case "GET /pulls/:number(\\d+)/threads/:threadId(\\d+)": {
      await allows(access, "pulls:read");
      return json(
        PullsOps.thread(access, number(), threadId()) ??
          notFound("review thread not found"),
      );
    }
    case "GET /pulls/comments": {
      await allows(access, "pulls:read");
      return json(
        PullsSql.selectRepoReviewComments(
          sql,
          repoId,
          Parse.queryAfter(url),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
        ),
      );
    }
    case "GET /pulls/comments/:commentId(\\d+)": {
      const answer = await can(access, "pulls:read");
      return json(
        PullsSql.selectReviewComment(sql, repoId, commentId()) ??
          PullsOps.draft(access, readerOf(access, answer), commentId()) ??
          notFound("comment not found"),
      );
    }
    case "PATCH /pulls/comments/:commentId(\\d+)": {
      const { body, bodyWas } = Parse.parseText(await readBody(request));
      const acting = await writerOrJob(access, "pulls:write");
      return json(
        PullsOps.editLineComment(
          access,
          acting,
          commentId(),
          body,
          now,
          bodyWas,
        ),
      );
    }
    case "DELETE /pulls/comments/:commentId(\\d+)": {
      const acting = await writerOrJob(access, "pulls:write");
      PullsOps.deleteLineComment(access, acting, commentId(), now);
      return noContent();
    }
    case "GET /pulls/comments/:commentId(\\d+)/reactions": {
      await allows(access, "pulls:read");
      PullsOps.mustReviewComment(access, commentId());
      return json(
        IssuesSql.selectReactions(
          sql,
          "review-comment",
          commentId(),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          Parse.reactionsCursor(url),
          {
            skip: skipParam(url),
            content: Parse.queryOneOf(url, "content", Issues.REACTIONS),
          },
        ),
      );
    }
    case "POST /pulls/comments/:commentId(\\d+)/reactions": {
      const content = Parse.parseReaction(await readBody(request));
      const acting = await writer(access, "pulls:write");
      const added = PullsOps.reactOnLine(
        access,
        acting,
        commentId(),
        content,
        now,
      );
      const reaction: Issues.ReactionVal = {
        subject: "review-comment",
        subjectId: commentId(),
        account: acting.actor.accountId,
        content,
        at: now,
      };
      return json(reaction, added ? 201 : 200);
    }
    case "DELETE /pulls/comments/:commentId(\\d+)/reactions/:content": {
      const acting = await writer(access, "pulls:write");
      PullsOps.unreactOnLine(
        access,
        acting,
        commentId(),
        Parse.reactionParam(params),
        now,
      );
      return noContent();
    }
    case "PUT /pulls/comments/:commentId(\\d+)/resolution": {
      const resolved = PullsParse.parseResolution(await readBody(request));
      const acting = await writer(access, "pulls:write");
      tx(() => {
        PullsOps.resolveThread(access, acting, commentId(), resolved, now);
        const pull = PullsSql.selectReviewCommentRow(sql, commentId())?.number;
        if (pull !== undefined) MergeOps.reconsider(access, pull, now);
      });
      return noContent();
    }
    case "GET /commits/:oid/pulls": {
      await allows(access, "pulls:read");
      const oid = PullsParse.oid(Parse.param(params, "oid"), "oid");
      return json({
        items: PullsSql.selectCommitPulls(sql, oid, COMMIT_PULLS).flatMap(
          (n) => {
            const pull = PullsSql.select(sql, repoId, n);
            return pull === undefined ? [] : [pull];
          },
        ),
      });
    }
    case "GET /pulls/versions": {
      const acting = await writer(access, "pulls:read");
      const thing = url.searchParams.get("thing");
      if (thing === null) return Parse.contract("thing is required");
      if (!PullsOps.mayReadHistory(access, acting, thing))
        return notFound("no such thing " + thing);
      const items = listVersions(sql, PullsSql.VERSIONS_TABLE, thing, {
        before: Parse.queryInt(url, "before"),
        limit: Parse.queryLimit(url, DEFAULT_LIMIT),
      });
      if (!thing.startsWith("pending/")) return json({ items });
      // A discarded pending review is its author's alone, as it was while pending: anyone else
      // finds nothing, as for a missing thing.
      const own = items.filter((v) => v.actor === acting.actor.accountId);
      if (own.length < items.length || own.length === 0)
        return notFound("no such thing " + thing);
      return json({ items: own });
    }
    case "POST /pulls/versions/restore": {
      const restore = Parse.parseRestore(await readBody(request));
      const acting = await writer(access, "pulls:write");
      PullsOps.restoreVersion(access, acting, restore, now);
      return noContent();
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

/**
 * Who may apply suggestions to a proposal: its author (as they'd push it again), or whoever may
 * review into its base; anyone else is refused as can() refuses pulls:review there.
 */
async function proposalApplier(
  access: Repo.ContextAccess,
  pull: PullsSql.PullRow,
): Promise<CanAnswer> {
  const author = IssuesSql.selectRow(access.context.sql, pull.number)?.authorId;
  const read = await can(access, "pulls:read");
  return read.subject.accountId !== null && read.subject.accountId === author
    ? read
    : can(access, "pulls:review", { ref: "refs/heads/" + pull.baseRef });
}

export { routePulls };
