// The listing aspect's ops (MECHANISMS.md §1, "Reading agents as a team"). GET /agents/listing:
// a page of the owner's agents' rows in tree order (or a subtree), newest change first (or only
// those ready for their owner), or by when each last spoke (or only those one agent
// made), for whoever reads the Tenant's people (an org's members too, as /feed/agents). Each row's
// status is answered only to a reader of that agent's statuses (the agent, its chain, the Tenant's
// owners), and what it's on only to a reader of its repository; for anyone else each is withheld and
// says so. No calls.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import * as CreatorPath from "@githost/lib/creator-path";
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as StatusOps from "../status/status-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as Listing from "./listing.ts";
import * as IncidentSql from "./incident-sql.ts";
import * as ListingSql from "./listing-sql.ts";
import * as RetiredSql from "./retired-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** One of the owner's agents as a query names it: its id, or its name. */
const agentIn = (text: string | null): number | string | null =>
  text !== null && /^[0-9]+$/.test(text) ? Number(text) : text;

/** GET /agents/listing's question from its query, or a 422 for one no index serves. */
function queryOf(params: URLSearchParams): Listing.Query {
  const sort = params.get("sort");
  if (
    sort !== "tree" &&
    sort !== "changed" &&
    sort !== "status" &&
    sort !== "incident" &&
    sort !== "machine"
  )
    throw invalid("sort: tree, changed, status, incident or machine");
  const cause = params.get("cause");
  const about = params.get("about");
  if ((sort === "incident") !== (cause !== null && about !== null))
    throw invalid("cause and about: both, with sort=incident alone");
  const below = agentIn(params.get("below"));
  const creator = agentIn(params.get("creator"));
  const readyText = params.get("ready");
  if (readyText !== null && readyText !== "1") throw invalid("ready: 1");
  const ready = readyText === "1";
  if (below !== null && sort !== "tree")
    throw invalid("below: in tree order only");
  if (ready && sort !== "changed")
    throw invalid("ready: in changed order only");
  if (creator !== null && sort !== "status")
    throw invalid("creator: in status order only");
  const repoText = params.get("repo");
  const repo = repoText === null ? null : Number(repoText);
  if (repo !== null && !(Number.isSafeInteger(repo) && repo > 0))
    throw invalid("repo: a repository's id");
  if (repo !== null && sort !== "machine")
    throw invalid("repo: in machine order only");
  const limitText = params.get("limit");
  const limit = limitText === null ? 30 : Number(limitText);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > Listing.MAX_PAGE)
    throw invalid("limit: 1 to " + String(Listing.MAX_PAGE));
  return {
    sort,
    incident: cause === null || about === null ? null : { cause, about },
    below,
    ready,
    creator,
    repo,
    after: params.get("after"),
    limit,
  };
}

/** GET /agents/listing/rows's ids: 1 to MAX_PAGE account ids, comma-separated. */
function idsOf(params: URLSearchParams): number[] {
  const text = params.get("ids") ?? "";
  const ids = text === "" ? [] : text.split(",").map(Number);
  if (
    ids.length < 1 ||
    ids.length > Listing.MAX_PAGE ||
    !ids.every((id) => Number.isSafeInteger(id) && id > 0)
  )
    throw invalid("ids: 1 to " + String(Listing.MAX_PAGE) + " account ids");
  return ids;
}

/** Whether the caller reads `agentId`'s statuses: a refusal is false, never the page's failure. */
function readsStatus(access: Tenant.ContextAccess, agentId: number): boolean {
  // auth's S(auth, listing) fills in its own agent lists' state, and reads no one's words.
  if (!TenantAuth.isPrincipal(access)) return false;
  try {
    StatusOps.requireAgent(access, agentId);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return false;
    throw error;
  }
}

/** The repository a goal names (`owner/name#12`, `owner/name:path`), its owner in lower case; null for one in words. */
function repoOf(goal: string): { owner: string; name: string } | null {
  const named = /^([^/"\s]+)\/([^#:\s]+)[#:]/.exec(goal);
  return named?.[1] === undefined || named[2] === undefined
    ? null
    : { owner: named[1].toLowerCase(), name: named[2] };
}

/**
 * Whether the reader may know what each row is on. A goal in a repository here: whoever reads that
 * repository. One in words, or in a repository another Tenant keeps, which can't be judged here: whoever
 * reads the agent's statuses. auth's lists (S(auth, listing)) get them all, and their fronts judge each
 * for who's looking. One read of the directory for the page.
 */
function goalReader(
  access: Tenant.ContextAccess,
  rows: readonly Listing.Row[],
): (goal: string, readsStatus: boolean) => boolean {
  const reader = TenantAuth.readerOf(access);
  if (reader.kind === "all") return () => true;
  const { sql, entity } = access.context;
  const here = DirectorySql.selectAccount(
    sql,
    entity.tenantId,
  )?.login.toLowerCase();
  const names = new Set(
    rows.flatMap((r) => {
      const repo = r.goal === null ? null : repoOf(r.goal);
      return repo?.owner === here && repo !== null ? [repo.name] : [];
    }),
  );
  const readable = new Set(
    DirectoryOps.byName(access.context, reader, [...names], Date.now())
      .repos.filter((r) => r.ownerId === entity.tenantId)
      .map((r) => r.name),
  );
  return (goal, readsStatus) => {
    const repo = repoOf(goal);
    return repo !== null && repo.owner === here
      ? readable.has(repo.name)
      : readsStatus;
  };
}

/**
 * A machine as `reader` sees it: its repository only where they read the agent's statuses, as what it's
 * on is, and whose Claude login it runs on only as whether they may open it (none, or theirs).
 */
function machineListed(
  machine: Listing.Machine | null,
  reads: boolean,
  reader: number | null,
): Listing.MachineListed | null {
  if (machine === null) return null;
  const { loginOf, repoId, ...rest } = machine;
  return {
    ...rest,
    repoId: reads ? repoId : null,
    mayOpen: loginOf === null || loginOf === reader,
  };
}

/**
 * Whether `reader` may call the goal the row holds, as auth's GoalOps.mayCall judges it (standsOver),
 * from the row's own path, whose agents run root first: a person stands over anyone; an agent stands
 * over another below it on the path, or one that has left it, and never over a person. A call stands
 * while no claim has come since and the goal hasn't been set again (`at` past `setAt`, as auth's
 * version says). Never the agent itself, and never a cleared goal.
 */
function mayCallOf(row: Listing.Row, reader: number | null): boolean {
  const { held } = row;
  if (
    held === null ||
    reader === null ||
    reader === row.accountId ||
    held.state === "cleared"
  )
    return false;
  const path = CreatorPath.idsOf(row.path);
  const over = (other: number): boolean => {
    if (reader === other || !isAgentId(reader)) return true;
    const mine = path.indexOf(reader);
    if (mine < 0 || !isAgentId(other)) return false;
    const theirs = path.indexOf(other);
    return theirs < 0 || mine < theirs;
  };
  const standing =
    held.lastCall !== null &&
    held.claim === null &&
    held.lastCall.at >= held.setAt
      ? held.lastCall
      : null;
  return over(held.setBy) && (standing === null || over(standing.by));
}

/**
 * A page's rows as their reader sees them: what each is on (goalReader), each status and the goal it was
 * given withheld unless they read the agent's, and for an organization, whether the person each chain starts from left it (one members
 * read per distinct person on the page, never per row).
 */
function listedOf(
  access: Tenant.ContextAccess,
  rows: readonly Listing.Row[],
): Listing.Listed[] {
  const { sql, entity } = access.context;
  const heads =
    entity.kind === "Organization"
      ? [...new Set(rows.flatMap((r) => (r.headId === null ? [] : [r.headId])))]
      : [];
  const members = new Set(
    ReachSql.whichMembers(sql, heads).map((m) => m.accountId),
  );
  const readsGoal = goalReader(access, rows);
  const reader = TenantAuth.isPrincipal(access)
    ? TenantAuth.principalOf(access).id
    : null;
  return rows.map((row) => {
    const reads = readsStatus(access, row.accountId);
    const knows = row.goal === null || readsGoal(row.goal, reads);
    return {
      ...row,
      machine: machineListed(row.machine, reads, reader),
      status: reads ? row.status : null,
      held: reads ? row.held : null,
      mayCall: reads && mayCallOf(row, reader),
      statusWithheld: !reads,
      goal: knows ? row.goal : null,
      goalWithheld: !knows,
      creatorLeft:
        row.retiredAt === null &&
        row.headId !== null &&
        heads.length > 0 &&
        !members.has(row.headId),
    };
  });
}

/**
 * Whether an agent of this Tenant asks only for those it made: below itself, or by itself as their
 * creator. It answers for them whatever repositories its grant names, so a grant narrowed to some
 * (which isn't inside for the Tenant's people) still lists its own; each row's `reads` judges the rest.
 */
function ownOnly(
  access: Tenant.ContextAccess,
  root: { readonly accountId: number } | null | undefined,
  creator: { readonly accountId: number } | null | undefined,
): boolean {
  if (!TenantAuth.isPrincipal(access)) return false;
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "agent" || p.owner !== access.context.entity.tenantId)
    return false;
  const self = root ?? creator;
  return (
    self !== undefined &&
    self !== null &&
    self.accountId === p.id &&
    (root === null || creator === null)
  );
}

/**
 * GET /agents/listing: a page of rows, one index range of at most `limit` + 1. The whole team by when
 * each last spoke is two, the live and the retired, each in that order already.
 */
function list(access: Tenant.ContextAccess, q: Listing.Query): Listing.Page {
  const { sql, entity } = access.context;
  const named = (agent: number | string | null) =>
    agent === null
      ? null
      : typeof agent === "number"
        ? ListingSql.select(sql, agent)
        : ListingSql.selectByLogin(sql, agent);
  const root = named(q.below);
  const creator = named(q.creator);
  if (!ownOnly(access, root, creator)) TenantAuth.requireInside(access);
  if (root === undefined || creator === undefined)
    return { agents: [], next: null, total: q.creator === null ? null : 0 };
  const live = ListingSql.page(sql, {
    sort: q.sort,
    incident: q.incident,
    below: root === null ? null : root.path,
    ready: q.ready,
    creator: creator?.accountId ?? null,
    repo: q.repo,
    after: q.after,
    limit: q.limit,
  });
  const rows =
    q.sort === "status" && q.creator === null
      ? [
          ...live,
          ...RetiredSql.page(
            sql,
            entity.tenantId,
            ListingSql.beforeOf(q.after),
            q.limit + 1,
          ),
        ].sort((x, y) =>
          y.saidAt === x.saidAt
            ? y.accountId - x.accountId
            : y.saidAt - x.saidAt,
        )
      : live;
  const shown = rows.slice(0, q.limit);
  const last = shown.at(-1);
  return {
    agents: listedOf(access, shown),
    next:
      rows.length > q.limit && last !== undefined
        ? q.sort === "tree"
          ? last.path
          : q.sort === "incident" || q.sort === "machine"
            ? String(last.accountId)
            : String(q.sort === "status" ? last.saidAt : last.changedAt) +
              "." +
              String(last.accountId)
        : null,
    total: creator?.created ?? null,
  };
}

/**
 * GET /agents/incidents: what stopped the owner's agents that nobody chose, by cause, most agents
 * first, for whoever reads the Tenant's people. At most MAX_INCIDENTS, their total, and the name of
 * the account each is about.
 */
function incidents(access: Tenant.ContextAccess): Listing.Incidents {
  TenantAuth.requireInside(access);
  return incidentsOf(access.context.sql);
}

function incidentsOf(sql: SqlStorage): Listing.Incidents {
  return {
    incidents: IncidentSql.most(sql, Listing.MAX_INCIDENTS).map((i) => ({
      ...i,
      login: i.about.startsWith("account:")
        ? (DirectorySql.selectAccount(
            sql,
            Number(i.about.slice("account:".length)),
          )?.login ?? null)
        : null,
    })),
    total: IncidentSql.total(sql),
    filling: ListingSql.fillAfter(sql) !== null,
  };
}

/**
 * GET /agents/listing/rows: the rows of `ids`, each a primary-key read, for whoever reads the
 * Tenant's people, and for auth's own lists of agents (S(auth, listing)), whose structure auth keeps
 * and whose state is here.
 */
function rows(
  access: Tenant.ContextAccess,
  ids: readonly number[],
): Listing.Rows {
  if (TenantAuth.isPrincipal(access)) TenantAuth.requireInside(access);
  const { sql } = access.context;
  return {
    agents: listedOf(
      access,
      ids.flatMap((id) => {
        const row = ListingSql.select(sql, id);
        return row === undefined ? [] : [row];
      }),
    ),
  };
}

export { idsOf, incidents, incidentsOf, list, queryOf, rows };
