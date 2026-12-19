// The status aspect's ops. An agent speaks for itself, at its home; githost adds who, when and, when
// the credential is a session's own, which session.
//
// Who reads: an agent's words may be about a private repository, and unlike an event a status isn't
// tied to one, so nothing later can check it against what the reader reads. So it's for those who
// answer for the agent: itself, its chain, and the Tenant's owners (as its activity is). Two
// narrowings activity doesn't need, since a front re-checks each event: a person in the chain of an
// organization's agent must still be a member, and a person's token narrowed to some repositories
// reads none.
//
// A status that names an issue is also read in that repository and in each other one its words name,
// from the copies the front delivers there (said/). Removing one empties the words everywhere.
//
// Only a removal makes calls: one for each copy, 1 + MAX_COPIES at most. It can be asked again: the
// second time does what the first didn't.
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as SaidClient from "../../said/said-client.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Listing from "../listing/listing.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as RetiredSql from "../listing/retired-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import { isInt, isObject, isStr, type Json } from "../tenant-parse.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as Status from "./status.ts";
import * as StatusSql from "./status-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notFound = (): HttpError =>
  new HttpError({
    status: 404,
    type: "not-found",
    message: "No such agent here",
  });

/** One line of what was written: runs of white space are one space. */
const line = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A repository's name as `owner/name`. */
const REPO_NAME = /^[^/\s#:]+\/[^/\s#:]+$/;

function parseIssueBody(value: unknown): Status.Issue | null {
  if (value === null) return null;
  if (
    isObject(value) &&
    isStr(value.repo) &&
    REPO_NAME.test(value.repo) &&
    isInt(value.repoId)
  ) {
    const { repoId, repo, number, path } = value;
    if (isInt(number) && number >= 1 && path === undefined)
      return { repo, number, repoId };
    if (isStr(path) && /^\S.{0,499}$/.test(path) && number === undefined)
      return { repo, path, repoId };
  }
  throw invalid(
    'issue: {"repoId", "repo": "owner/name", "number"} or {"repoId", "repo", "path"}',
  );
}

/** The other repositories to have a copy: none without an issue. */
function parseCopies(value: unknown, issue: Status.Issue | null): number[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > Status.MAX_COPIES ||
    (issue === null && value.length > 0)
  )
    throw invalid(
      "copies: at most " +
        String(Status.MAX_COPIES) +
        " repositories' ids, and only beside an issue",
    );
  return value.map((id: unknown) => {
    if (!isInt(id)) throw invalid("copies: repositories' ids");
    return id;
  });
}

/** `POST /statuses`'s body: 422 saying what's too long, so the agent can say it shorter. */
function parseBody(body: Json): Status.Saying {
  if (!isStr(body.text) || line(body.text) === "")
    throw invalid("text: what you're on, in a sentence");
  const text = line(body.text);
  if (text.length > Status.MAX_TEXT)
    throw invalid(
      "text: at most " +
        String(Status.MAX_TEXT) +
        " characters; this is " +
        String(text.length),
    );
  const issue = parseIssueBody(body.issue);
  return { text, issue, copies: parseCopies(body.copies, issue) };
}

/** A status as the owner's listing row shows it: its words, the issue they name, when. */
function listedOf(s: Status.Val): Listing.Status {
  const issue = s.issue;
  return {
    id: s.id,
    text: s.text,
    issue:
      issue === null
        ? null
        : "number" in issue
          ? { repo: issue.repo, repoId: issue.repoId, number: issue.number }
          : { repo: issue.repo, repoId: issue.repoId, path: issue.path },
    at: s.at,
  };
}

/**
 * A removed status leaves the listing row, when it's the one shown there; a retired agent's place moves
 * to what it said before it.
 */
function unlist(
  sql: SqlStorage,
  agentId: number,
  statusId: number,
  at: number,
): void {
  if (ListingSql.select(sql, agentId)?.status?.id === statusId)
    ListingSql.setStatus(sql, agentId, null, at);
  RetiredSql.place(sql, agentId);
}

/** `POST /statuses`: the agent acting says what it's on, at its own home. */
function say(
  access: Tenant.ContextAccess,
  def: Status.Saying,
  now: number,
): Status.Val {
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "agent")
    throw new HttpError({
      status: 403,
      type: "not-an-agent",
      message: "Only an agent says what it's on",
    });
  // An expired grant is 401 here, as everywhere the agent acts.
  TenantAuth.reposWithin(access, p);
  const { sql, entity } = access.context;
  if (p.owner !== entity.tenantId) throw notFound();
  const said = StatusSql.insert(sql, {
    ...def,
    at: now,
    agentId: p.id,
    creatorId: DirectorySql.selectChain(sql, p.id)?.[0] ?? null,
    session: p.session,
  });
  DirectorySql.setSaid(sql, p.id, said.id);
  ListingSql.setStatus(sql, p.id, listedOf(said), now);
  return said;
}

/**
 * Whether the caller is the Tenant's owner; 403 for a token narrowed to some repositories, a
 * person's or an agent's. The token is what's judged, not an agent's grant: one whose grant is
 * narrow still reads its own statuses and its agents'.
 */
function readsAll(access: Tenant.ContextAccess): boolean {
  const p = TenantAuth.principalOf(access);
  // An expired grant is 401 here, as everywhere the agent acts.
  TenantAuth.reposWithin(access, p);
  if (p.token !== null && p.token.repos !== "all")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A status can be about any repository: this takes a token for every repository",
    });
  return TenantAuth.isOwner(access, p);
}

/** A person who isn't in the organization any more reads nothing of its agents', whoever made them. */
function requireStillIn(access: Tenant.ContextAccess): void {
  const { sql, entity } = access.context;
  const p = TenantAuth.principalOf(access);
  if (
    p.kind !== "agent" &&
    entity.kind === "Organization" &&
    ReachSql.selectMember(sql, p.id) === undefined
  )
    throw notFound();
}

/** The agent itself, its chain, or the Tenant's owners: 404 for anyone else. */
function requireAgent(access: Tenant.ContextAccess, agentId: number): void {
  if (!readsAll(access)) requireStillIn(access);
  ViewsOps.requireAgentReader(access, agentId);
}

/**
 * The agents `creatorId` made: for the creator, whoever reads the creator when it's an agent here
 * (its chain is in theirs), or the Tenant's owners. 404 for anyone else.
 */
function requireCreator(access: Tenant.ContextAccess, creatorId: number): void {
  if (readsAll(access)) return;
  requireStillIn(access);
  const p = TenantAuth.principalOf(access);
  // A person in their own right (the check above says they're still in), not an agent: an agent
  // must be one homed here, which requireAgentReader says.
  if (p.kind !== "agent" && p.id === creatorId) return;
  ViewsOps.requireAgentReader(access, creatorId);
}

/** Every agent's here: the Tenant's owners. */
function requireAll(access: Tenant.ContextAccess): void {
  if (!readsAll(access)) throw notFound();
}

/** `GET /statuses/:id`: one, for whoever reads its agent's; 404 alike for none and anyone else. */
function get(access: Tenant.ContextAccess, id: number): Status.Val {
  const status = StatusSql.select(access.context.sql, id);
  if (status === undefined) throw notFound();
  requireAgent(access, status.agentId);
  return status;
}

/**
 * `GET /statuses/newest`, for a front: the agent's newest status to a caller who reads its statuses
 * (requireAgent), judged here from the caller's own seal, never from the front's word; to anyone
 * else, a stranger included, only the repositories its newest statuses named, each with the status
 * that last named it, for the front to ask as that caller: so no repository answers with an older
 * one than the newest that named it. Ids, never words: the front sees nothing the caller doesn't.
 */
function newest(access: Tenant.ContextAccess, agentId: number): Status.Newest {
  const { sql } = access.context;
  try {
    requireAgent(access, agentId);
    return { reads: true, status: StatusSql.selectNow(sql, agentId) };
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      (error.status !== 401 && error.status !== 403 && error.status !== 404)
    )
      throw error;
  }
  return {
    reads: false,
    named: StatusSql.selectNamedIn(
      sql,
      agentId,
      Status.NEWEST_LOOKED,
      Status.NEWEST_REPOS,
    ),
  };
}

/** `GET /statuses`: newest first. */
function list(access: Tenant.ContextAccess, q: Status.ListQuery): Status.List {
  if (q.of.kind === "agent") requireAgent(access, q.of.accountId);
  else if (q.of.kind === "creator") requireCreator(access, q.of.accountId);
  else requireAll(access);
  const rows = StatusSql.list(access.context.sql, q.of, q.before, q.limit + 1);
  const statuses = rows.slice(0, q.limit);
  return {
    statuses,
    next: rows.length > q.limit ? (statuses.at(-1)?.id ?? null) : null,
  };
}

/** Where a page of agents ended, as `next` writes it: `<status>.<agent>`. */
function placeOf(after: string): DirectorySql.AgentPlace {
  const m = /^(\d{1,15})\.(\d{1,15})$/.exec(after);
  if (m === null)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "after is a page's next",
    });
  return { said: Number(m[1]), id: Number(m[2]) };
}

/**
 * `GET /statuses/latest`: a page of agents, each with the newest thing it said, or null; whoever
 * spoke last first.
 */
function latest(
  access: Tenant.ContextAccess,
  q: Status.LatestQuery,
  now: number,
): Status.LatestPage {
  if (q.creatorId === null) requireAll(access);
  else requireCreator(access, q.creatorId);
  const { sql, entity } = access.context;
  const places = DirectorySql.selectAgentIds(
    sql,
    entity.tenantId,
    q.creatorId,
    q.after === null ? null : placeOf(q.after),
    q.limit + 1,
  );
  const shown = places.slice(0, q.limit);
  const page = shown.map((p) => p.id);
  const last = shown.at(-1);
  const said = StatusSql.selectLatest(sql, page);
  const acted =
    q.repoId === null
      ? new Map<number, number>()
      : ViewsSql.selectActedIn(sql, page, q.repoId, now - RetentionOps.KEEP_MS);
  return {
    agents: page.map((agentId) => ({
      agentId,
      status: said.get(agentId) ?? null,
      actedAt: acted.get(agentId) ?? null,
    })),
    next:
      places.length > q.limit && last !== undefined
        ? String(last.said) + "." + String(last.id)
        : null,
  };
}

/**
 * Empty the copies of one in every repository given it but `except` (a call each, at most
 * 1 + MAX_COPIES). Each is asked whatever the others answer, then a failure is thrown. A repository
 * that's gone holds nothing.
 */
async function emptyCopies(
  context: Tenant.Context,
  status: Status.Val,
  by: number,
  except?: number,
): Promise<void> {
  const repos = StatusSql.selectCopies(context.sql, status.id).filter(
    (id) => id !== except,
  );
  if (repos.length === 0) return;
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "status", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const done = await Promise.allSettled(
    repos.map((repoId) =>
      SaidClient.removeFromHome(
        { RepoDomain: context.env.RepoDomain, token },
        repoId,
        { homeId: context.entity.tenantId, statusId: status.id },
        { by, agentId: status.agentId },
      ),
    ),
  );
  for (const r of done)
    if (
      r.status === "rejected" &&
      !(r.reason instanceof HttpError && r.reason.status === 404)
    )
      throw r.reason;
}

/**
 * `DELETE /statuses/:id`: the agent itself, on any of its tokens (as it says one), or the Tenant's
 * owners. The copies go first, so a failure leaves it listed here and asking again finishes.
 */
async function remove(
  access: Tenant.ContextAccess,
  id: number,
  now: number,
): Promise<void> {
  const { context } = access;
  const p = TenantAuth.principalOf(access);
  const status = StatusSql.select(context.sql, id);
  if (status === undefined) throw notFound();
  if (p.id !== status.agentId) {
    requireAgent(access, status.agentId);
    if (!readsAll(access))
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "Only the agent that said it or its owner removes a status",
      });
  }
  if (status.removed !== null) return;
  await emptyCopies(context, status, p.id);
  StatusSql.remove(context.sql, id, { by: p.id, at: now });
  unlist(context.sql, status.agentId, id, now);
}

/**
 * The same from a repository that has a copy, which has judged who asks: 404 for a status it wasn't
 * given, so a repository removes only what was said about it. The other copies go too: what's removed
 * is a secret or a person's details, wherever it's read. The one that asks empties its own after this.
 */
async function removeFrom(
  context: Tenant.Context,
  id: number,
  from: Status.RemovedFrom,
): Promise<void> {
  const status = StatusSql.select(context.sql, id);
  if (
    status === undefined ||
    !StatusSql.selectCopies(context.sql, id).includes(from.repoId)
  )
    throw notFound();
  if (status.removed !== null) return;
  await emptyCopies(context, status, from.by, from.repoId);
  StatusSql.remove(context.sql, id, from);
  unlist(context.sql, status.agentId, id, from.at);
}

export {
  get,
  latest,
  list,
  newest,
  parseBody,
  remove,
  removeFrom,
  requireAgent,
  requireAll,
  requireCreator,
  say,
};
