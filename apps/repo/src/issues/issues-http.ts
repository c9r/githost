// The issues aspect's endpoint handlers, on ISSUES_ROUTES: the row a request matches is the one that
// states who may call it and what it costs, so the router matches the table itself (route-guard.ts)
// and dispatches on the row. Each handler calls can() once with the action GitHub's token
// permissions need, builds Acting from its answer, and runs one op (one transaction). Reads that
// only read call storage directly.
//
// A pull request's issue part is served here too, so a route on a number that turns out to be a pull
// asks can() for the pulls action instead (reading the row first costs no subrequest).
import type { OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import { listVersions } from "@githost/lib/versions";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { actingOf, actingWithJob, readerOf } from "../repo/acting.ts";
import type { Action } from "../repo/actions.ts";
import { allows, can } from "../repo/can.ts";
import { MAX_PAGE } from "../repo/repo.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordNumbers from "../record/record-numbers.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Issues from "./issues.ts";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as Path from "../merge-queue/merge-queue-path.ts";
import * as NotifyTeams from "../notify/notify-teams.ts";
import * as IssuesImport from "./issues-import.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as Parse from "./issues-parse.ts";
import { ISSUES_ROUTES } from "./issues-routes.ts";
import * as IssuesSql from "./issues-sql.ts";
import * as IssuesSubs from "./issues-subs.ts";
import * as IssuesTypes from "./issues-types.ts";
import * as IssuesDeps from "./issues-deps.ts";
import * as IssuesDepsAway from "./issues-deps-away.ts";
import * as IssuesXref from "./issues-xref.ts";

/** How many items a page answers when the caller doesn't say. */
const DEFAULT_LIMIT = 30;
/** A picker's q, cut to its first 100 characters (the gateway's). */
const MAX_PICKER_Q = 100;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function noContent(): Response {
  return new Response(null, { status: 204 });
}

/** The request's JSON body, or a contract error (400). An empty body reads as null. */
async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

function openedOf(access: Repo.ContextAccess): OpenedClaims | undefined {
  const { claims, iss } = access;
  return claims === undefined || iss === undefined
    ? undefined
    : { claims, iss };
}

/** The writer can() lets through for `action`: Acting, for the op's own per-field rules. */
async function writer(
  access: Repo.ContextAccess,
  action: Action,
): Promise<Issues.Acting> {
  return actingOf(access, await can(access, action));
}

/** writer, for a write a CI job's token may make too (actingWithJob). */
async function writerOrJob(
  access: Repo.ContextAccess,
  action: Action,
): Promise<Issues.Acting> {
  return actingWithJob(access, await can(access, action));
}

/**
 * Main's check of whom a write names: each must be someone the Tenant says it may name here (POST
 * /reach/roles, 1; none when nobody is named). `assignable`, for assignees: never an organization;
 * one who writes, or a member who reads. `people`, for whom a decision asks: a person or an agent
 * who reads this repository. `reviewers`: a person or an agent given any role here, read included,
 * as GitHub asks readers for reviews; a public repository's openness gives nobody a role, so a
 * stranger isn't asked. 422 naming those who aren't.
 */
async function mustReach(
  access: Repo.ContextAccess,
  field: string,
  ids: readonly Repo.AccountId[] | undefined,
  only: "assignable" | "people" | "reviewers",
): Promise<void> {
  if (ids === undefined || ids.length === 0) return;
  const { entity, ports } = access.context;
  const asked = [...new Set(ids)];
  const answer = await ports.tenant.roles(entity.tenantId, {
    repos: [entity.repoId],
    accounts: asked,
    ...(only === "reviewers"
      ? { people: true, granted: true }
      : { [only]: true }),
  });
  const ok = new Set(answer.roles.map((r) => r.accountId));
  const refused = asked.filter((id) => !ok.has(id));
  if (refused.length > 0)
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        field +
        ": " +
        refused.map((id) => "account " + String(id)).join(", ") +
        {
          assignable: " cannot be assigned in this repository",
          people: " isn't a person or agent who reads this repository",
          reviewers: " isn't a person or agent with access to this repository",
        }[only],
    });
}

/** Assignees: mustReach's `assignable`. */
const mustAssign = (
  access: Repo.ContextAccess,
  field: string,
  ids: readonly Repo.AccountId[] | undefined,
): Promise<void> => mustReach(access, field, ids, "assignable");

/** The issues action, or the pulls one when `number` is a pull request's issue part. */
function actionFor(
  access: Repo.ContextAccess,
  number: number,
  issues: Action,
  pulls: Action,
): Action {
  return IssuesSql.selectRow(access.context.sql, number)?.isPull === 1
    ? pulls
    : issues;
}

/**
 * GET /issues/texts: the text of each of `numbers` that's here, judged as reading that one is: issues
 * by issues:read, pull requests by pulls:read, each asked only when there's one. What the caller may
 * not read is left out; a caller who may read none of them is refused.
 */
async function textsOf(
  access: Repo.ContextAccess,
  numbers: readonly number[],
): Promise<Issues.Texts> {
  const rows = IssuesSql.selectTexts(access.context.sql, numbers);
  const issues = rows.filter((r) => r.isPull === 0);
  const pulls = rows.filter((r) => r.isPull !== 0);
  const asked = [
    ...(issues.length > 0 || pulls.length === 0
      ? [{ action: "issues:read" as const, of: issues }]
      : []),
    ...(pulls.length > 0 ? [{ action: "pulls:read" as const, of: pulls }] : []),
  ];
  const texts: { number: number; body: string }[] = [];
  let refused: HttpError | undefined;
  for (const { action, of } of asked)
    try {
      await allows(access, action);
      texts.push(...of.map((r) => ({ number: r.number, body: r.body })));
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 403) throw e;
      refused = e;
    }
  if (texts.length === 0 && refused !== undefined) throw refused;
  return { texts };
}

function reactionAnswer(
  acting: Issues.Acting,
  subject: Issues.ReactionSubject,
  subjectId: number,
  content: Issues.Reaction,
  now: number,
  added: boolean,
): Response {
  const reaction: Issues.ReactionVal = {
    subject,
    subjectId,
    account: acting.actor.accountId,
    content,
    at: now,
  };
  return json(reaction, added ? 201 : 200);
}

/** GET …/versions: a thing's history, to whoever may read it. */
function versionsOf(
  access: Repo.ContextAccess,
  table: string,
  url: URL,
): Response {
  const thing = url.searchParams.get("thing");
  if (thing === null) return Parse.contract("thing is required");
  return json({
    items: listVersions(access.context.sql, table, thing, {
      before: Parse.queryInt(url, "before"),
      limit: Parse.queryLimit(url, DEFAULT_LIMIT),
    }),
  });
}

/**
 * An issues route whose number, or comment id, is an issue file's (record/record-numbers.ts):
 * undefined when it isn't, and the route is the issues aspect's own.
 */
async function routeFile(
  access: Repo.ContextAccess,
  { request, url }: Routing<Env>,
  key: string,
  params: Readonly<Record<string, string>>,
  now: number,
): Promise<Response | undefined> {
  const onComment = key.includes(" /issues/comments/:commentId");
  if (onComment) {
    const id = Parse.numberParam(params, "commentId");
    if (!RecordNumbers.isFileComment(id)) return undefined;
    switch (key) {
      case "GET /issues/comments/:commentId(\\d+)":
        return json(
          IssuesSql.withMentioned(access.context.sql, [
            await RecordNumbers.readComment(access, id),
          ])[0],
        );
      case "PATCH /issues/comments/:commentId(\\d+)": {
        const { body } = Parse.parseText(await readBody(request));
        return json(await RecordNumbers.editComment(access, id, body, now));
      }
      case "DELETE /issues/comments/:commentId(\\d+)":
        await RecordNumbers.deleteComment(access, id, now);
        return noContent();
      case "GET /issues/comments/:commentId(\\d+)/reactions":
        await RecordNumbers.readComment(access, id);
        return json({ items: [], next: null });
      default:
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "this comment is a file, which takes no reactions",
        });
    }
  }
  if (!key.includes(" /issues/:number")) return undefined;
  const f = RecordNumbers.fileAt(
    access.context.sql,
    Parse.numberParam(params, "number"),
  );
  if (f === undefined) return undefined;
  const limit = (): number => Parse.queryLimit(url, DEFAULT_LIMIT);
  switch (key) {
    case "GET /issues/:number(\\d+)":
      return json(await RecordNumbers.read(access, f));
    case "GET /issues/:number(\\d+)/page":
      return json(
        IssuesSql.withMentionedPage(
          access.context.sql,
          await RecordNumbers.page(access, f, pageParams(url)),
        ),
      );
    case "PATCH /issues/:number(\\d+)": {
      const { patch } = Parse.parseIssuePatch(await readBody(request));
      return json(await RecordNumbers.edit(access, f, patch, now));
    }
    case "POST /issues/:number(\\d+)/promote": {
      const { promotion } = Parse.parsePromotion(await readBody(request));
      return json(await RecordNumbers.promote(access, f, promotion, now), 201);
    }
    case "GET /issues/:number(\\d+)/comments": {
      const last = lastOf(url);
      const page = await RecordNumbers.comments(
        access,
        f,
        last === undefined
          ? {
              offset: Parse.queryAfter(url) + skipParam(url),
              limit: limit(),
            }
          : { last },
      );
      return json({
        ...page,
        items: IssuesSql.withMentioned(access.context.sql, page.items),
      });
    }
    case "POST /issues/:number(\\d+)/comments": {
      const { body, mentions } = Parse.parseText(await readBody(request));
      return json(
        await RecordNumbers.comment(access, f, { body, mentions }, now),
        201,
      );
    }
    case "GET /issues/:number(\\d+)/timeline":
      return json(
        await RecordNumbers.timeline(
          access,
          f,
          Parse.timelineCursor(url, "cursor")?.offset ?? 0,
          limit(),
        ),
      );
    // What changed in a file is its history, in git: no events of ours, and no reactions.
    case "GET /issues/:number(\\d+)/events":
    case "GET /issues/:number(\\d+)/reactions":
      await RecordNumbers.read(access, f);
      return json({ items: [], next: null });
    case "POST /issues/:number(\\d+)/labels":
    case "DELETE /issues/:number(\\d+)/labels/:name": {
      const add = request.method === "POST";
      const names = add
        ? Parse.parseLabelNames(await readBody(request))
        : [Parse.param(params, "name")];
      return json(
        await RecordNumbers.label(
          access,
          f,
          names,
          add ? "add" : "remove",
          now,
        ),
      );
    }
    case "PUT /issues/:number(\\d+)/labels": {
      const names = Parse.parseLabelNames(await readBody(request));
      return json(await RecordNumbers.edit(access, f, { labels: names }, now));
    }
    case "POST /issues/:number(\\d+)/assignees":
    case "DELETE /issues/:number(\\d+)/assignees": {
      const accounts = Parse.parseAccounts(await readBody(request));
      const how = request.method === "POST" ? "add" : "remove";
      return json(
        await RecordNumbers.change(
          access,
          f,
          { assignees: { accounts, how } },
          now,
        ),
      );
    }
    case "POST /issues/:number(\\d+)/cross-references":
    case "DELETE /issues/:number(\\d+)/sub-issue-link":
    case "GET /issues/:number(\\d+)/sub-issue-of":
    case "GET /issues/:number(\\d+)/lists":
    case "GET /subscriptions":
      return undefined;
    // An issue file's parent and children are in its front matter, not sub-issues here.
    case "GET /issues/:number(\\d+)/sub_issues":
      await RecordNumbers.read(access, f);
      return json({
        items: [],
        order: [],
        next: null,
      } satisfies Issues.SubIssuePage);
    // Nor dependencies: those are numbered issues'.
    case "GET /issues/:number(\\d+)/dependencies/blocked_by":
    case "GET /issues/:number(\\d+)/dependencies/blocking":
      await RecordNumbers.read(access, f);
      return json({
        items: [],
        next: null,
        elsewhere: [],
      } satisfies Issues.DependencyPage);
    case "PUT /issues/:number(\\d+)/dependencies-elsewhere":
    case "DELETE /issues/:number(\\d+)/dependencies-elsewhere":
    case "POST /issues/:number(\\d+)/dependencies/blocked_by":
    case "PUT /issues/:number(\\d+)/dependencies/blocked_by":
    case "DELETE /issues/:number(\\d+)/dependencies/blocked_by/:by(\\d+)":
      return RecordNumbers.notOfAFile(f, "it has no dependencies");
    case "GET /issues/:number(\\d+)/family":
      await RecordNumbers.read(access, f);
      return json({
        parent: null,
        subIssues: [],
        blockedBy: [],
        blocking: [],
      } satisfies Issues.Family);
    case "GET /issues/:number(\\d+)/parent":
      await RecordNumbers.read(access, f);
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "#" + String(f.number) + " has no parent",
      });
    case "POST /issues/:number(\\d+)/sub_issues":
    case "DELETE /issues/:number(\\d+)/sub_issue":
    case "PATCH /issues/:number(\\d+)/sub_issues/priority":
    case "PUT /issues/:number(\\d+)/parent-elsewhere":
    case "DELETE /issues/:number(\\d+)/parent-elsewhere":
    case "POST /issues/:number(\\d+)/sub-issues-elsewhere":
    case "DELETE /issues/:number(\\d+)/sub-issues-elsewhere":
      return RecordNumbers.notOfAFile(
        f,
        "its parent and children are in its front matter, not sub-issues",
      );
    case "GET /issues/:number(\\d+)/subscription":
    case "PUT /issues/:number(\\d+)/subscription":
      return RecordNumbers.notOfAFile(
        f,
        "an issue file has no subscriptions yet",
      );
    default:
      return RecordNumbers.notOfAFile(
        f,
        key.includes("/lock")
          ? "a file can't be locked"
          : "a file takes no reactions",
      );
  }
}

/** GET …/page's parameters, checked here (400) and read again by the window. */
function pageParams(url: URL): Issues.PageParams {
  return {
    timelineAfter:
      Parse.timelineCursor(url, "timeline_after") === undefined
        ? undefined
        : (url.searchParams.get("timeline_after") ?? undefined),
    timelineFrom: Parse.queryInt(url, "timeline_from"),
  };
}

/** GET …/comments' `last`: the last N, oldest first, with no page after them. */
function lastOf(url: URL): number | undefined {
  const last = Parse.queryInt(url, "last");
  if (last !== undefined && (last < 1 || last > MAX_PAGE))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "last must be between 1 and " + String(MAX_PAGE),
    });
  return last;
}

/** The account a subscription is the caller's own: a person's or an agent's, never a job's. */
async function subscriber(
  access: Repo.ContextAccess,
  action: Action,
): Promise<number> {
  const answer = await can(access, action);
  const id = answer.subject.accountId;
  if (id === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "only an account subscribes",
    });
  return id;
}

/** Every route of ISSUES_ROUTES: the row, the caller, one op. */
async function routeIssues(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    ISSUES_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql, entity } = access.context;
  const repoId = entity.repoId;
  const now = Date.now();
  const number = (): number => Parse.numberParam(params, "number");
  const commentId = (): number => Parse.numberParam(params, "commentId");
  const issueAction = (issues: Action, pulls: Action): Action =>
    actionFor(access, number(), issues, pulls);

  const key = route.method + " " + route.path;
  const onFile = await routeFile(access, routing, key, params, now);
  if (onFile !== undefined) return onFile;
  switch (key) {
    case "GET /issues": {
      await allows(access, "issues:read");
      await IssuesTypes.freshTypes(access, now);
      const query = Parse.parseIssueQuery(url);
      if (query.files === true)
        return json(
          await RecordNumbers.list(
            access,
            query,
            Parse.queryLimit(url, DEFAULT_LIMIT),
            skipParam(url),
          ),
        );
      return json(
        IssuesSql.list(
          sql,
          repoId,
          query,
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
        ),
      );
    }
    case "GET /issues/similar": {
      await allows(access, "issues:read");
      const title = url.searchParams.get("title") ?? "";
      if (title.trim() === "" || title.length > Issues.MAX_TITLE)
        throw new HttpError({
          status: 400,
          type: "contract",
          message:
            "title must have 1 to " + String(Issues.MAX_TITLE) + " characters",
        });
      return json(
        await RecordNumbers.similar(
          access,
          title,
          Parse.queryInt(url, "except"),
        ),
      );
    }
    case "POST /issues": {
      const open = Parse.parseIssueOpen(await readBody(request));
      const answer = await can(access, "issues:write");
      const acting = actingWithJob(access, answer);
      await mustAssign(access, "assignees", open.create.assignees);
      const filed = await RecordNumbers.open(access, answer, open.create, now);
      await IssuesTypes.typesFor(access, open.create.type, now);
      if (!("kept" in filed))
        return json(
          { ...filed, kept: "file", refused: null } satisfies Issues.Opened,
          201,
        );
      const teamMentions = await NotifyTeams.expand(
        access.context,
        open.teams,
        acting.actor.accountId,
      );
      return json(
        {
          ...IssuesOps.openIssue(
            access,
            acting,
            { ...open, teamMentions },
            now,
          ),
          kept: filed.kept,
          refused: filed.refused,
        } satisfies Issues.Opened,
        201,
      );
    }
    case "GET /issues/:number(\\d+)": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      return json(IssuesOps.mustIssue(access, number()));
    }
    case "GET /issues/:number(\\d+)/page": {
      const answer = await can(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      await IssuesTypes.pickerTypes(access, now);
      return json(
        IssuesSql.withMentionedPage(
          sql,
          IssuesOps.withholdPage(
            access,
            answer.withheld,
            PullsOps.readIssuePage(
              access,
              readerOf(access, answer),
              number(),
              pageParams(url),
            ),
          ),
        ),
      );
    }
    case "GET /issues/:number(\\d+)/lists": {
      await can(access, issueAction("issues:read", "pulls:read"));
      return json(
        IssuesOps.readLists(
          access,
          number(),
          (url.searchParams.get("q") ?? "").slice(0, MAX_PICKER_Q),
          Parse.queryLimit(url, DEFAULT_LIMIT),
        ),
      );
    }
    case "PATCH /issues/:number(\\d+)": {
      const { patch, mentions, teams } = Parse.parseIssuePatch(
        await readBody(request),
      );
      const acting = await writerOrJob(
        access,
        issueAction("issues:write", "pulls:write"),
      );
      await mustAssign(access, "assignees", patch.assignees);
      await IssuesTypes.typesFor(access, patch.type, now);
      const teamMentions = await NotifyTeams.expand(
        access.context,
        NotifyTeams.newlyMentioned(
          patch.body === undefined ? [] : teams,
          IssuesSql.selectRow(sql, number())?.body ?? "",
        ),
        acting.actor.accountId,
      );
      const edited = access.context.storage.transactionSync(() => {
        const e = IssuesOps.editIssue(
          access,
          acting,
          { number: number(), patch, mentions, teamMentions },
          now,
        );
        // A pull closed through its issue part turns its auto-merge off; reopened, it's listed
        // under its base and computed again. In the edit's transaction.
        const base = e.isPull
          ? PullsSql.selectRow(access.context.sql, e.number)?.baseRef
          : undefined;
        if (base !== undefined)
          MergeQueueOps.pullEdited(
            access,
            Path.domainPath,
            e.number,
            { state: patch.state },
            base,
            now,
          );
        // Closed: its open decisions are withdrawn (decisions-ops).
        if (patch.state === "closed")
          DecisionsOps.withdraw(access, acting, e.number, null, now);
        return e;
      });
      return json(edited);
    }
    case "POST /issues/:number(\\d+)/promote": {
      const { promotion, mentions, teams } = Parse.parsePromotion(
        await readBody(request),
      );
      const acting = await writer(access, "issues:write");
      const teamMentions = await NotifyTeams.expand(
        access.context,
        teams,
        acting.actor.accountId,
      );
      return json(
        IssuesSubs.promoteItem(
          access,
          acting,
          { number: number(), promotion, mentions, teamMentions },
          now,
        ),
        201,
      );
    }
    case "POST /issues/:number(\\d+)/cross-references": {
      const source = Parse.parseCrossReference(await readBody(request));
      if (
        !IssuesXref.received(access.context, number(), source, now, {
          actor: source.by ?? null,
          act: null,
        })
      )
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "issue " + String(number()) + " not found",
        });
      return noContent();
    }
    case "GET /issues/:number(\\d+)/subscription": {
      const who = await subscriber(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      IssuesOps.mustIssue(access, number());
      const found = IssuesSql.selectSubscription(sql, number(), who);
      if (found === undefined)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "not subscribed to " + String(number()),
        });
      return json(found);
    }
    case "PUT /issues/:number(\\d+)/subscription": {
      const on = Parse.parseSubscribed(await readBody(request));
      const who = await subscriber(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      IssuesOps.mustIssue(access, number());
      access.context.storage.transactionSync(() => {
        IssuesSql.watchIssue(sql, number(), who, on, now);
      });
      const kept = IssuesSql.selectSubscription(sql, number(), who);
      return json(kept);
    }
    case "GET /subscriptions": {
      const who = await subscriber(access, "issues:read");
      const limit = Math.min(Parse.queryLimit(url, DEFAULT_LIMIT), MAX_PAGE);
      const after = Parse.queryInt(url, "after") ?? 0;
      const page = IssuesSql.selectSubscribedBy(sql, who, after, limit);
      const last = page.at(-1);
      return json({
        subscriptions: page,
        next: page.length === limit && last !== undefined ? last.number : null,
      });
    }
    case "POST /issues/import": {
      const { path } = Parse.parseImport(await readBody(request));
      const acting = await writer(access, "members:admin");
      const { issue, outcome } = await IssuesImport.importIssue(
        access,
        acting,
        path,
        now,
      );
      // 201 made it, 202 walked one more commit of its file (call again), 200 the walk is done.
      return json(
        issue,
        outcome === "made" ? 201 : outcome === "walked" ? 202 : 200,
      );
    }
    case "PUT /issues/:number(\\d+)/lock": {
      const lock = Parse.parseLock(await readBody(request));
      const acting = await writerOrJob(
        access,
        issueAction("issues:triage", "pulls:triage"),
      );
      IssuesOps.lockIssue(access, acting, number(), lock, now);
      return noContent();
    }
    case "DELETE /issues/:number(\\d+)/lock": {
      const acting = await writerOrJob(
        access,
        issueAction("issues:triage", "pulls:triage"),
      );
      IssuesOps.lockIssue(access, acting, number(), { locked: false }, now);
      return noContent();
    }
    case "POST /issues/:number(\\d+)/labels":
    case "PUT /issues/:number(\\d+)/labels": {
      const names = Parse.parseLabelNames(await readBody(request));
      const acting = await writerOrJob(
        access,
        issueAction("issues:triage", "pulls:triage"),
      );
      if (route.method === "POST")
        return json(
          IssuesOps.labelIssue(access, acting, number(), names, "add", now),
        );
      return json(
        IssuesOps.editIssue(
          access,
          acting,
          { number: number(), patch: { labels: names }, mentions: [] },
          now,
        ),
      );
    }
    case "DELETE /issues/:number(\\d+)/labels/:name": {
      const acting = await writerOrJob(
        access,
        issueAction("issues:triage", "pulls:triage"),
      );
      return json(
        IssuesOps.labelIssue(
          access,
          acting,
          number(),
          [Parse.param(params, "name")],
          "remove",
          now,
        ),
      );
    }
    case "POST /issues/:number(\\d+)/assignees":
    case "DELETE /issues/:number(\\d+)/assignees": {
      const accounts = Parse.parseAccounts(await readBody(request));
      const acting = await writerOrJob(
        access,
        issueAction("issues:triage", "pulls:triage"),
      );
      // Taking someone off needs no check: only adding does.
      if (route.method === "POST")
        await mustAssign(access, "assignees", accounts);
      return json(
        IssuesOps.assignIssue(
          access,
          acting,
          number(),
          accounts,
          route.method === "POST" ? "add" : "remove",
          now,
        ),
      );
    }
    case "GET /issues/:number(\\d+)/sub_issues": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      IssuesOps.mustIssue(access, number());
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      const skip = skipParam(url);
      // One order, here and elsewhere (at most MAX_SUB_ISSUES): those here whole, the rest as keys.
      const keys = IssuesSql.selectSubKeys(sql, number());
      const order = keys.slice(skip, skip + limit);
      const here = IssuesSql.selectIssuesByNumber(
        sql,
        repoId,
        order.flatMap((k) => (k.repoId === null ? [k.number] : [])),
      );
      return json({
        items: order.flatMap((k) => {
          const issue = k.repoId === null ? here.get(k.number) : undefined;
          return issue === undefined ? [] : [issue];
        }),
        order,
        next: keys.length > skip + limit ? String(skip + limit) : null,
      } satisfies Issues.SubIssuePage);
    }
    case "GET /issues/:number(\\d+)/dependencies/blocked_by":
    case "GET /issues/:number(\\d+)/dependencies/blocking": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      IssuesOps.mustIssue(access, number());
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      const skip = skipParam(url);
      const items = IssuesSql.selectDependencyIssues(
        sql,
        repoId,
        number(),
        route.path.endsWith("blocking") ? "blocking" : "blocked_by",
        limit + 1,
        skip,
      );
      const side = route.path.endsWith("blocking") ? "blocking" : "blocked_by";
      return json({
        items: items.slice(0, limit),
        next: items.length > limit ? String(skip + limit) : null,
        elsewhere:
          skip > 0
            ? []
            : IssuesSql.selectDependenciesAway(sql, number(), side).map(
                (d) => ({ repoId: d.repoId, number: d.other }),
              ),
      } satisfies Issues.DependencyPage);
    }
    case "PUT /issues/:number(\\d+)/dependencies-elsewhere": {
      const add = Parse.parseDependencyElsewhereAdd(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(IssuesDepsAway.addAway(access, acting, number(), add, now));
    }
    case "DELETE /issues/:number(\\d+)/dependencies-elsewhere": {
      const { side, other } = Parse.parseDependencyElsewhere(
        await readBody(request),
      );
      const acting = await writerOrJob(access, "issues:triage");
      IssuesDepsAway.dropAway(access, acting, number(), side, other, now);
      return json(IssuesOps.mustIssue(access, number()));
    }
    case "POST /issues/:number(\\d+)/dependency-link": {
      const tell = Parse.parseDependencyTell(await readBody(request));
      const kept =
        tell.open === null
          ? IssuesDepsAway.dropAway(
              access,
              "told",
              number(),
              tell.side,
              tell.other,
              now,
            )
          : IssuesDepsAway.toldState(
              access,
              number(),
              tell.side,
              tell.other,
              tell.open,
            );
      if (!kept)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "#" + String(number()) + " keeps no such dependency",
        });
      return noContent();
    }
    case "POST /issues/:number(\\d+)/dependencies/blocked_by": {
      const by = Parse.parseBlockedBy(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesDeps.changeBlockedBy(
          access,
          acting,
          number(),
          { add: [by], remove: [] },
          now,
        ),
        201,
      );
    }
    case "DELETE /issues/:number(\\d+)/dependencies/blocked_by/:by(\\d+)": {
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesDeps.changeBlockedBy(
          access,
          acting,
          number(),
          { add: [], remove: [Parse.numberParam(params, "by")] },
          now,
        ),
      );
    }
    case "PUT /issues/:number(\\d+)/dependencies/blocked_by": {
      const change = Parse.parseBlockedByChange(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesDeps.changeBlockedBy(access, acting, number(), change, now),
      );
    }
    case "GET /issues/:number(\\d+)/family": {
      await can(access, issueAction("issues:read", "pulls:read"));
      IssuesOps.mustIssue(access, number());
      return json(IssuesSql.selectFamily(sql, repoId, number()));
    }
    case "GET /issues/:number(\\d+)/parent": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      const { parent } = IssuesOps.mustIssue(access, number());
      if (parent === null)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "#" + String(number()) + " has no parent",
        });
      return json(IssuesOps.mustIssue(access, parent));
    }
    case "POST /issues/:number(\\d+)/sub_issues": {
      const add = Parse.parseSubIssueAdd(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.addSubIssue(access, acting, number(), add, now),
        201,
      );
    }
    case "DELETE /issues/:number(\\d+)/sub_issue": {
      const sub = Parse.parseSubIssueId(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.removeSubIssue(access, acting, number(), sub, now),
      );
    }
    case "PATCH /issues/:number(\\d+)/sub_issues/priority": {
      const move = Parse.parseSubIssueMove(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(IssuesSubs.moveSubIssue(access, acting, number(), move, now));
    }
    case "PUT /issues/:number(\\d+)/parent-elsewhere": {
      const take = Parse.parseParentElsewhereTake(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.takeParentElsewhere(access, acting, number(), take, now),
      );
    }
    case "DELETE /issues/:number(\\d+)/parent-elsewhere": {
      const parent = Parse.parseElsewhere(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      IssuesSubs.dropParentElsewhere(access, acting, number(), parent, now);
      return noContent();
    }
    case "POST /issues/:number(\\d+)/sub-issues-elsewhere": {
      const add = Parse.parseSubIssueElsewhereAdd(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.addSubIssueElsewhere(access, acting, number(), add, now),
        201,
      );
    }
    case "DELETE /issues/:number(\\d+)/sub-issues-elsewhere": {
      const sub = Parse.parseElsewhere(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.removeSubIssueElsewhere(access, acting, number(), sub, now),
      );
    }
    case "GET /issues/:number(\\d+)/sub-issue-of": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      const sub = {
        repoId: Parse.queryInt(url, "repo_id") ?? 0,
        number: Parse.queryInt(url, "number") ?? 0,
      };
      if (!IssuesSql.hasSubElsewhere(sql, number(), sub))
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "no such sub-issue of #" + String(number()),
        });
      return json(IssuesOps.mustIssue(access, number()));
    }
    case "DELETE /issues/:number(\\d+)/sub-issue-link": {
      const { end, other } = Parse.parseSubLinkDrop(await readBody(request));
      if (IssuesSql.selectRow(sql, number()) === undefined)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "issue " + String(number()) + " not found",
        });
      if (end === "sub")
        IssuesSubs.dropParentElsewhere(access, "told", number(), other, now);
      else
        IssuesSubs.removeSubIssueElsewhere(
          access,
          "told",
          number(),
          other,
          now,
        );
      return noContent();
    }
    case "GET /issues/:number(\\d+)/comments": {
      await can(access, issueAction("issues:read", "pulls:read"));
      IssuesOps.mustIssue(access, number());
      const last = lastOf(url);
      if (last !== undefined) {
        return json({
          items: IssuesSql.withMentioned(
            sql,
            IssuesSql.selectLastComments(sql, repoId, number(), last),
          ),
          next: null,
        });
      }
      const page = IssuesSql.selectComments(
        sql,
        repoId,
        number(),
        Parse.queryAfter(url),
        Parse.queryLimit(url, DEFAULT_LIMIT),
        skipParam(url),
      );
      return json({ ...page, items: IssuesSql.withMentioned(sql, page.items) });
    }
    case "POST /issues/:number(\\d+)/comments": {
      const { body, mentions, teams } = Parse.parseText(
        await readBody(request),
      );
      const acting = await writerOrJob(
        access,
        issueAction("issues:write", "pulls:write"),
      );
      const teamMentions = await NotifyTeams.expand(
        access.context,
        teams,
        acting.actor.accountId,
      );
      const n = number();
      // A pull's comment is a turn: stamped strictly after its latest (PullsOps.turnAt). No await
      // between the stamp, the write and the refresh, so nothing interleaves.
      const isPull = IssuesSql.selectRow(access.context.sql, n)?.isPull === 1;
      const at = isPull ? PullsOps.turnAt(access, n, now) : now;
      const posted = IssuesOps.commentOn(
        access,
        acting,
        { number: n, body, mentions, teamMentions },
        at,
      );
      // A reply can hand the turn back: the pull's stored waiting-on follows it.
      if (isPull) PullsOps.refreshWaiting(access, n);
      return json(posted, 201);
    }
    case "GET /issues/:number(\\d+)/timeline": {
      const { withheld } = await can(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      IssuesOps.mustIssue(access, number());
      const after = Parse.timelineCursor(url, "cursor") ?? null;
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      const page = IssuesSql.selectTimeline(
        sql,
        repoId,
        number(),
        after,
        limit,
      );
      return json({
        ...page,
        items: IssuesOps.withholdItems(access, withheld, page.items),
      });
    }
    case "POST /mentions/heard": {
      const heard = Parse.parseMentionsHeard(await readBody(request));
      return json({ kept: IssuesSql.insertMentionsHeard(sql, heard) });
    }
    case "GET /issues/comments": {
      const page = await RecordNumbers.repoComments(access, {
        after: Parse.queryAfter(url),
        since: Parse.queryInt(url, "since") ?? 0,
        limit: Parse.queryLimit(url, DEFAULT_LIMIT),
        skip: skipParam(url),
      });
      return json({ ...page, items: IssuesSql.withMentioned(sql, page.items) });
    }
    case "GET /issues/:number(\\d+)/events": {
      const { withheld } = await can(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      IssuesOps.mustIssue(access, number());
      const page = IssuesSql.selectEvents(
        sql,
        repoId,
        number(),
        Parse.queryAfter(url),
        Parse.queryLimit(url, DEFAULT_LIMIT),
        skipParam(url),
      );
      return json({
        ...page,
        items: IssuesOps.withhold(access, withheld, page.items),
      });
    }
    case "GET /issues/comments/:commentId(\\d+)": {
      await allows(access, "issues:read");
      return json(
        IssuesSql.withMentioned(sql, [
          IssuesSql.selectComment(sql, repoId, commentId()) ??
            IssuesOps.notFound("comment not found"),
        ])[0],
      );
    }
    case "PATCH /issues/comments/:commentId(\\d+)": {
      const { body, bodyWas, mentions } = Parse.parseText(
        await readBody(request),
      );
      const acting = await writerOrJob(access, "issues:write");
      return json(
        IssuesOps.editComment(
          access,
          acting,
          { commentId: commentId(), body, bodyWas, mentions },
          now,
        ),
      );
    }
    case "DELETE /issues/comments/:commentId(\\d+)": {
      const acting = await writerOrJob(access, "issues:write");
      IssuesOps.deleteComment(access, acting, commentId(), now);
      return noContent();
    }
    case "GET /issues/:number(\\d+)/reactions":
    case "GET /issues/comments/:commentId(\\d+)/reactions": {
      await allows(access, "issues:read");
      const onIssue = route.path.startsWith("/issues/:number");
      const subjectId = onIssue ? number() : commentId();
      if (onIssue) IssuesOps.mustIssue(access, subjectId);
      else if (IssuesSql.selectComment(sql, repoId, subjectId) === undefined)
        IssuesOps.notFound("comment not found");
      return json(
        IssuesSql.selectReactions(
          sql,
          onIssue ? "issue" : "issue-comment",
          subjectId,
          Parse.queryLimit(url, DEFAULT_LIMIT),
          Parse.reactionsCursor(url),
          {
            skip: skipParam(url),
            content: Parse.queryOneOf(url, "content", Issues.REACTIONS),
          },
        ),
      );
    }
    case "POST /issues/:number(\\d+)/reactions":
    case "POST /issues/comments/:commentId(\\d+)/reactions": {
      const content = Parse.parseReaction(await readBody(request));
      const onIssue = route.path.startsWith("/issues/:number");
      const acting = await writer(access, "issues:write");
      const change: IssuesOps.ReactionChange = {
        subject: onIssue ? "issue" : "issue-comment",
        subjectId: onIssue ? number() : commentId(),
        content,
      };
      const added = IssuesOps.react(access, acting, change, now);
      return reactionAnswer(
        acting,
        change.subject,
        change.subjectId,
        content,
        now,
        added,
      );
    }
    case "DELETE /issues/:number(\\d+)/reactions/:content":
    case "DELETE /issues/comments/:commentId(\\d+)/reactions/:content": {
      const onIssue = route.path.startsWith("/issues/:number");
      const acting = await writer(access, "issues:write");
      IssuesOps.unreact(
        access,
        acting,
        {
          subject: onIssue ? "issue" : "issue-comment",
          subjectId: onIssue ? number() : commentId(),
          content: Parse.reactionParam(params),
        },
        now,
      );
      return noContent();
    }
    case "GET /labels": {
      await allows(access, "issues:read");
      const q = url.searchParams.get("q");
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      if (q !== null)
        return json(IssuesSql.selectLabelPicker(sql, repoId, q, limit));
      const order = Parse.labelOrder(url);
      const cursor = url.searchParams.get("cursor") ?? undefined;
      if (
        order.sort === "created" &&
        cursor !== undefined &&
        !/^\d{1,15}$/.test(cursor)
      )
        return Parse.contract("cursor must be a label's id with sort=created");
      return json(
        IssuesSql.selectLabels(
          sql,
          repoId,
          cursor,
          limit,
          skipParam(url),
          order,
        ),
      );
    }
    case "GET /labels/:name": {
      await allows(access, "issues:read");
      return json(
        IssuesSql.selectLabelByName(sql, repoId, Parse.param(params, "name")) ??
          IssuesOps.notFound("label not found"),
      );
    }
    case "PUT /labels/:name": {
      const save = Parse.parseLabelSave(
        Parse.param(params, "name"),
        await readBody(request),
      );
      const acting = await writerOrJob(access, "issues:triage");
      return json(IssuesOps.saveLabel(access, acting, save, now));
    }
    case "DELETE /labels/:name": {
      const acting = await writerOrJob(access, "issues:triage");
      IssuesOps.deleteLabel(access, acting, Parse.param(params, "name"), now);
      return noContent();
    }
    case "GET /milestones": {
      await allows(access, "issues:read");
      const q = url.searchParams.get("q");
      const state =
        Parse.queryOneOf(url, "state", ["open", "closed", "all"]) ?? "open";
      if (q !== null)
        return json(
          IssuesSql.selectMilestonePicker(
            sql,
            repoId,
            q,
            state,
            Parse.queryLimit(url, DEFAULT_LIMIT),
          ),
        );
      return json(
        IssuesSql.selectMilestones(
          sql,
          repoId,
          state,
          Parse.queryAfter(url),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
        ),
      );
    }
    case "GET /milestones/:number(\\d+)": {
      await allows(access, "issues:read");
      return json(
        IssuesSql.selectMilestone(sql, repoId, number()) ??
          IssuesOps.notFound("milestone not found"),
      );
    }
    case "POST /milestones":
    case "PATCH /milestones/:number(\\d+)": {
      const save = Parse.parseMilestoneSave(
        route.method === "POST" ? undefined : number(),
        await readBody(request),
      );
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesOps.saveMilestone(access, acting, save, now),
        route.method === "POST" ? 201 : 200,
      );
    }
    case "DELETE /milestones/:number(\\d+)": {
      const acting = await writerOrJob(access, "issues:triage");
      IssuesOps.deleteMilestone(access, acting, number(), now);
      return noContent();
    }
    case "GET /issues/link-facts": {
      await allows(access, "issues:read");
      return json(IssuesSql.selectLinkFacts(sql, Parse.parseLinkNumbers(url)));
    }
    case "GET /issues/texts": {
      return json(await textsOf(access, Parse.parseTextNumbers(url)));
    }
    case "GET /issues/versions": {
      const acting = await writer(access, "issues:read");
      const thing = url.searchParams.get("thing");
      if (thing === null) return Parse.contract("thing is required");
      if (!IssuesOps.mayReadHistory(access, acting, thing))
        return IssuesOps.notFound("no such thing " + thing);
      return versionsOf(access, IssuesSql.VERSIONS_TABLE, url);
    }
    case "POST /issues/versions/restore": {
      const restore = Parse.parseRestore(await readBody(request));
      const acting = await writer(access, "issues:write");
      IssuesOps.restoreVersion(access, acting, restore, now);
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

export {
  DEFAULT_LIMIT,
  json,
  noContent,
  readBody,
  openedOf,
  writer,
  writerOrJob,
  mustAssign,
  mustReach,
  versionsOf,
  routeIssues,
};
