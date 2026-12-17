// What an agent reads about those around it (MCP's whoami, and `statuses` under its own maker): who
// it answers to, the agents the same account made, and the ones it made.
//
// An agent beside another isn't in its chain, so it isn't one of those who answer for it
// (status-ops.ts), and it may work in repositories the reader can't see. This Tenant can't judge a
// repository homed elsewhere, so these two reads answer every status with its repository, and the
// front leaves out what its caller can't read (POST /reads/readable, one call whoever owns them).
// That's why only mcp, which does, may ask (tenant-routes.ts).
//
// No calls. Every list is bounded: MAX_AROUND agents, one page of statuses, and a count that stops.
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as Status from "./status.ts";
import * as StatusSql from "./status-sql.ts";
import * as ViewsSql from "../views/views-sql.ts";

/** The agent acting, homed here, and whoever made it: 404 for anyone else. */
function requireSelf(access: Tenant.ContextAccess): {
  readonly id: number;
  readonly makerId: number | null;
  readonly readsIssues: boolean;
} {
  const p = TenantAuth.principalOf(access);
  // An expired grant is 401 here, as everywhere the agent acts.
  TenantAuth.reposWithin(access, p);
  const { sql, entity } = access.context;
  if (p.kind !== "agent" || p.owner !== entity.tenantId)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such agent here",
    });
  return {
    id: p.id,
    makerId: DirectorySql.selectChain(sql, p.id)?.[0] ?? null,
    readsIssues: [access.grant, p.token].every(
      (limits) => limits === null || limits.scopes["issues"] !== undefined,
    ),
  };
}

/** A removed status says nothing. */
const spoken = (s: Status.Val | undefined): Status.Val | null =>
  s === undefined || s.removed !== null ? null : s;

/** The agents `creatorId` made here but `except`, whoever spoke last first, and how many in all. */
function madeBy(
  context: Tenant.Context,
  creatorId: number,
  except: number | null,
): Status.Group {
  const { sql, entity } = context;
  const { tenantId } = entity;
  const ids = DirectorySql.selectAgentIds(
    sql,
    tenantId,
    creatorId,
    null,
    Status.MAX_AROUND + 1,
  )
    .map((a) => a.id)
    .filter((id) => id !== except)
    .slice(0, Status.MAX_AROUND);
  const said = StatusSql.selectLatest(sql, ids);
  const counted = DirectorySql.countAgentsMadeBy(
    sql,
    tenantId,
    creatorId,
    Status.MAX_COUNTED + 1,
  );
  return {
    agents: ids.map((agentId) => ({
      agentId,
      status: spoken(said.get(agentId)),
    })),
    total:
      Math.min(counted, Status.MAX_COUNTED) -
      (except === null || counted === 0 ? 0 : 1),
    capped: counted > Status.MAX_COUNTED,
  };
}

const NONE: Status.Group = { agents: [], total: 0, capped: false };

/** `GET /statuses/around`: the agent acting, and those around it. */
function around(access: Tenant.ContextAccess): Status.Around {
  const { context } = access;
  const { sql, entity } = context;
  const { id, makerId, readsIssues } = requireSelf(access);
  const maker =
    makerId === null ? undefined : DirectorySql.selectAccount(sql, makerId);
  const makerIsHere =
    maker?.kind === "Bot" && maker.ownerId === entity.tenantId;
  const newest = StatusSql.selectLatest(
    sql,
    makerIsHere ? [id, maker.accountId] : [id],
  );
  const own = spoken(newest.get(id));
  return {
    readsIssues,
    own,
    earlier:
      own === null
        ? null
        : (StatusSql.selectEarlier(sql, new Map([[id, own]])).get(id) ?? null),
    maker:
      makerId === null
        ? null
        : { accountId: makerId, status: spoken(newest.get(makerId)) },
    beside: makerId === null ? NONE : madeBy(context, makerId, id),
    made: madeBy(context, id, null),
  };
}

/**
 * Kinds kept in the agent's activity that githost noticed about its work rather than the agent did:
 * an overlap is found when it pushes, under its name. Asking it whether its status still holds
 * because of one lists githost's words as its own (it was told "found githost/githost" nine times).
 */
const NOT_ACTS: readonly string[] = ["overlap.found"];

/**
 * What an agent's own acts are about: a ref it pushed, an issue or pull request it opened, changed or
 * merged, and a comment or review it wrote. Anything else in its activity is githost's work done in
 * its name: a push's workflow runs, jobs, check runs and suites carry the pusher as their actor, and
 * listing them told agents they had "queued issue #1215" (githost#80).
 */
const ACTS_ABOUT: readonly string[] = [
  "ref",
  "issue",
  "pull",
  "issue-comment",
  "review",
  "review-comment",
];

/**
 * What an act was about, as the agent would name it. A comment's or a review's own subject is its
 * id, which nobody names it by; the issue or pull request it's on is in the payload (`issue` for a
 * comment, with `isPull`; `pull` for a review and a comment on the diff).
 */
function aboutWhat(
  kind: string | null,
  id: string | null,
  payload: unknown,
): { kind: string; id: string } | null {
  if (kind === null || id === null) return null;
  if (
    kind !== "issue-comment" &&
    kind !== "review" &&
    kind !== "review-comment"
  )
    return { kind, id };
  if (typeof payload !== "object" || payload === null) return null;
  if (kind === "issue-comment") {
    const issue = "issue" in payload ? payload.issue : undefined;
    const isPull = "isPull" in payload && payload.isPull === true;
    return typeof issue === "number"
      ? { kind: isPull ? "pull" : "issue", id: String(issue) }
      : null;
  }
  const pull = "pull" in payload ? payload.pull : undefined;
  return typeof pull === "number" ? { kind: "pull", id: String(pull) } : null;
}

/**
 * `GET /statuses/since`: what the agent acting last said it was on, and what it did since, wherever
 * it acted (its home keeps that: views' actor feed), newest first. For githost's plugin, which asks
 * the agent whether its status still holds once it has done something since. One index read, no
 * calls. Its own acts only, so nothing here is another's to judge.
 */
function since(access: Tenant.ContextAccess, now: number): Status.Since {
  const { sql } = access.context;
  const { id } = requireSelf(access);
  const own = spoken(StatusSql.selectLatest(sql, [id]).get(id));
  const retainedSince = now - RetentionOps.KEEP_MS;
  // Strictly after it: what it did in the same millisecond came before it said so.
  const from =
    own === null ? retainedSince : Math.max(retainedSince, own.at + 1);
  const rows = ViewsSql.selectActed(
    sql,
    id,
    from,
    null,
    null,
    Status.MAX_SINCE + 1,
    NOT_ACTS,
    ACTS_ABOUT,
  );
  return {
    own,
    acted: rows.slice(0, Status.MAX_SINCE).map((r) => {
      const payload: unknown = JSON.parse(r.payload);
      const head =
        r.kind === "refs.pushed" &&
        typeof payload === "object" &&
        payload !== null &&
        "new" in payload &&
        typeof payload.new === "string" &&
        !/^0+$/.test(payload.new)
          ? payload.new
          : null;
      return {
        at: r.at,
        repoId: r.repoId,
        kind: r.kind,
        subject: aboutWhat(r.subjectKind, r.subjectId, payload),
        title: r.title,
        head,
      };
    }),
    more: rows.length > Status.MAX_SINCE,
    retainedSince,
  };
}

/** `GET /statuses/beside`: what the agents its maker made said, itself among them, newest first. */
function beside(
  access: Tenant.ContextAccess,
  before: number | null,
  limit: number,
): Status.Beside {
  const { makerId, readsIssues } = requireSelf(access);
  if (makerId === null) return { readsIssues, statuses: [], next: null };
  const rows = StatusSql.list(
    access.context.sql,
    { kind: "creator", accountId: makerId },
    before,
    limit + 1,
  );
  const statuses = rows.slice(0, limit);
  return {
    readsIssues,
    statuses,
    next: rows.length > limit ? (statuses.at(-1)?.id ?? null) : null,
  };
}

export { around, beside, since };
