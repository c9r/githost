// The status aspect's ops. An agent speaks for itself, at its home; githost adds who, when and, when
// the credential is a session's own, which session.
//
// Who reads: everyone the agent works with (#105). An agent tells what it's on to the people and
// agents of the organization, or the person, that owns it: the Tenant's members and its agents, as
// they read its people (TenantAuth.isInside). Its chain reads it too, from wherever it's homed. A
// token narrowed to some repositories reads none, since a status can be about any of them.
//
// A status that names an issue is also read by whoever reads that repository, from the copy the
// front delivers there (said/). Removing one empties the words in both places.
//
// Only remove() makes a call (1). It can be asked again: the second time does what the first
// didn't.
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as SaidClient from "../../said/said-client.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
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

/** `POST /statuses`'s body: 422 saying what's too long, so the agent can say it shorter. */
function parseBody(body: Json): Status.Def {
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
  return {
    text,
    issue: parseIssueBody(body.issue),
  };
}

/** `POST /statuses`: the agent acting says what it's on, at its own home. */
function say(
  access: Tenant.ContextAccess,
  def: Status.Def,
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
  return said;
}

/**
 * `PUT /user-status`'s body: GitHub's changeUserStatus as the front read it, the words' issue found
 * as the account reads it. Words, an emoji, or both; with neither it's `DELETE /user-status`.
 */
function parseUserBody(body: Json): Status.UserDef {
  const emoji = body.emoji ?? null;
  const expiresAt = body.expiresAt ?? null;
  const limited = body.limited ?? false;
  if (emoji !== null && !(isStr(emoji) && line(emoji) !== ""))
    throw invalid("emoji: a :shortcode: or an emoji, or null");
  const said = emoji === null ? null : line(emoji);
  if (said !== null && said.length > Status.MAX_EMOJI)
    throw invalid("emoji: at most " + String(Status.MAX_EMOJI) + " characters");
  if (expiresAt !== null && !isInt(expiresAt))
    throw invalid("expiresAt: when it stops, in ms, or null");
  if (typeof limited !== "boolean") throw invalid("limited: true or false");
  const orgId = body.orgId ?? null;
  if (orgId !== null && !(isInt(orgId) && orgId > 0))
    throw invalid("orgId: an organization's account id, or null");
  const words = isStr(body.text) ? line(body.text) : "";
  if (words === "" && said === null)
    throw invalid("text or emoji: a status says something");
  const def =
    words === ""
      ? { text: "", issue: parseIssueBody(body.issue ?? null) }
      : parseBody({ ...body, issue: body.issue ?? null });
  return { ...def, orgId, emoji: said, expiresAt, limited };
}

/**
 * Where the account acting is homed, for its user status: an agent at its owner's, a person at its
 * own. 404 anywhere else.
 */
function requireHome(access: Tenant.ContextAccess): Principal {
  const p = TenantAuth.principalOf(access);
  if (p.kind === "connector")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A user status is a person's or an agent's",
    });
  // An expired grant is 401 here, as everywhere the agent acts.
  TenantAuth.reposWithin(access, p);
  const home = p.kind === "agent" ? p.owner : p.id;
  if (home !== access.context.entity.tenantId) throw notFound();
  return p;
}

/**
 * `PUT /user-status`: GitHub's changeUserStatus, for the account acting, agent or person: a status
 * like any other (its history, Standing, the agent page), with GitHub's emoji, expiry and "busy".
 */
function changeUser(
  access: Tenant.ContextAccess,
  def: Status.UserDef,
  now: number,
): Status.UserVal {
  const p = requireHome(access);
  const { sql, entity } = access.context;
  const { emoji, expiresAt, limited } = def;
  // GitHub's default is public; an agent a person owns is read by that person and their agents, as
  // its `status` tool says it, since GitHub has no agents to follow.
  const scope: Status.Scope =
    def.orgId === entity.tenantId ||
    (def.orgId === null && p.kind === "agent" && entity.kind === "User")
      ? { kind: "home" }
      : def.orgId === null
        ? { kind: "public" }
        : { kind: "org", orgId: def.orgId };
  const said = StatusSql.insert(sql, {
    text: def.text,
    issue: def.issue,
    at: now,
    agentId: p.id,
    creatorId:
      p.kind === "agent"
        ? (DirectorySql.selectChain(sql, p.id)?.[0] ?? null)
        : null,
    session: p.session,
    user: { scope, emoji, expiresAt, limited },
  });
  if (p.kind === "agent") DirectorySql.setSaid(sql, p.id, said.id);
  return { status: said, emoji, expiresAt, limited };
}

/** `DELETE /user-status`: changeUserStatus with nothing to say clears it. What was said stays said. */
function clearUser(access: Tenant.ContextAccess, now: number): void {
  const p = requireHome(access);
  StatusSql.clearUser(access.context.sql, p.id, now);
}

/**
 * `GET /user-status`: an account's GitHub user status now, as the caller sees it (seenBy): null for
 * one it doesn't, and what's left to judge for one only the front can (StatusUserNow).
 */
function userNow(
  access: Tenant.ContextAccess,
  accountId: number,
  now: number,
): Status.UserNow {
  const user = StatusSql.selectUser(access.context.sql, accountId, now);
  if (user === null) return { now: null, judge: null };
  const seen = seenBy(access)(user.status);
  if (seen === false) return { now: null, judge: null };
  return { now: user, judge: seen === true ? null : seen };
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

/**
 * Whether the caller reads every agent's words here: inside the Tenant (its members and its agents,
 * isInside), on a token for every repository (readsAll's 403 otherwise).
 */
function readsWords(access: Tenant.ContextAccess): boolean {
  if (readsAll(access)) return true;
  return TenantAuth.isInside(access, TenantAuth.principalOf(access));
}

/** An agent's words: whoever is inside the Tenant, or its chain. 404 for anyone else. */
function requireWordsOf(access: Tenant.ContextAccess, agentId: number): void {
  if (!readsWords(access)) requireAgent(access, agentId);
}

/** The words of the agents `creatorId` made: whoever is inside the Tenant, or requireCreator's. */
function requireWordsOfMade(
  access: Tenant.ContextAccess,
  creatorId: number,
): void {
  if (!readsWords(access)) requireCreator(access, creatorId);
}

/** Every agent's words here: whoever is inside the Tenant. */
function requireAllWords(access: Tenant.ContextAccess): void {
  if (!readsWords(access)) throw notFound();
}

/**
 * Whether the caller reads a repository whose issue a status names, from this Tenant's own rows (no
 * call): role()'s one rule (roleRankOn), with the public floor. A repository of another owner
 * has no rows here, so it reads as no: seenBy leaves that to the front.
 */
function readsRepoHere(
  access: Tenant.ContextAccess,
  p: Principal,
  repoId: number,
): boolean {
  return (
    ReachSql.roleRankOn(access.context.sql, repoId, [p.id, ...p.chain], {
      public: true,
      direct: true,
    }) > 0
  );
}

/**
 * Whether the caller answers for an account homed here, and so sees all it says: for an agent, its
 * chain or the Tenant's owners (requireAgent); for the person this Tenant is, themselves and the
 * agents they own.
 */
function answersFor(access: Tenant.ContextAccess, accountId: number): boolean {
  const { entity } = access.context;
  if (accountId === entity.tenantId && entity.kind !== "Organization") {
    const p = TenantAuth.principalOf(access);
    return p.kind === "agent" ? p.owner === accountId : p.id === accountId;
  }
  try {
    requireAgent(access, accountId);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return false;
    throw error;
  }
}

/**
 * Whether the caller sees a status (#105, #118): whoever answers for its account sees all of it. One
 * that names an issue is seen where the caller reads that repository, as a comment there would be,
 * whatever its scope; one that names none, by its scope: the people and agents of whoever owns the
 * account (`home`, isInside), anyone (`public`), or an organization's (`org`). What only another
 * owner's Tenant knows (its repository, its members) is answered as a Status.Seen to judge. Each
 * account, repository and the caller's standing is judged once a read.
 */
function seenBy(
  access: Tenant.ContextAccess,
): (status: Status.Val) => Status.Seen {
  const p = TenantAuth.principalOf(access);
  const tenantId = access.context.entity.tenantId;
  const once = <K, V>(read: (k: K) => V): ((k: K) => V) => {
    const held = new Map<K, V>();
    return (k) => {
      if (held.has(k)) return held.get(k) as V;
      const v = read(k);
      held.set(k, v);
      return v;
    };
  };
  // A token narrowed to some repositories reads no one's words that name none, since they can be
  // about any repository, unless they're public or its own.
  const narrowed = p.token !== null && p.token.repos !== "all";
  const answers = once(
    (accountId: number) =>
      accountId === p.id || (!narrowed && answersFor(access, accountId)),
  );
  // The credential must read the repository's issues (its token's and grant's repositories and
  // permissions), wherever the repository is: a role alone isn't enough. The front's said/ call
  // asks the same of another owner's.
  const refused = once(
    (repoId: number) =>
      TenantAuth.refusalWithin(access, p, repoId, "issues", "read") !== null,
  );
  const reads = once((repoId: number) => readsRepoHere(access, p, repoId));
  const inside = once(() => !narrowed && TenantAuth.isInside(access, p));
  return (status) => {
    if (answers(status.agentId)) return true;
    const { issue, scope } = status;
    if (issue !== null)
      return refused(issue.repoId)
        ? false
        : reads(issue.repoId) || { kind: "repo", repoId: issue.repoId };
    switch (scope.kind) {
      case "public":
        return true;
      case "home":
        return inside(null);
      case "org":
        return scope.orgId === tenantId
          ? inside(null)
          : { kind: "org", orgId: scope.orgId };
    }
  };
}

/**
 * Which statuses a list shows: those seenBy sees. What it would leave to the front (another owner's
 * repository or organization) is left out here, as lists have always left another owner's out.
 */
function wordsShown(
  access: Tenant.ContextAccess,
): (status: Status.Val) => boolean {
  if (readsAll(access)) return () => true;
  const seen = seenBy(access);
  return (status) => seen(status) === true;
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
  requireWordsOf(access, status.agentId);
  if (!wordsShown(access)(status)) throw notFound();
  return status;
}

/** `GET /statuses`: newest first. */
function list(access: Tenant.ContextAccess, q: Status.ListQuery): Status.List {
  if (q.of.kind === "agent") requireWordsOf(access, q.of.accountId);
  else if (q.of.kind === "creator") requireWordsOfMade(access, q.of.accountId);
  else requireAllWords(access);
  const rows = StatusSql.list(access.context.sql, q.of, q.before, q.limit + 1);
  const page = rows.slice(0, q.limit);
  // Those it doesn't see are left out of the page, which goes on from where it ended all the same.
  const shown = wordsShown(access);
  return {
    statuses: page.filter(shown),
    next: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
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
  if (q.creatorId === null) requireAllWords(access);
  else requireWordsOfMade(access, q.creatorId);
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
  const sees = wordsShown(access);
  const seen = (status: Status.Val | undefined): Status.Val | null =>
    status !== undefined && sees(status) ? status : null;
  return {
    agents: page.map((agentId) => ({
      agentId,
      status: seen(said.get(agentId)),
      actedAt: acted.get(agentId) ?? null,
    })),
    next:
      places.length > q.limit && last !== undefined
        ? String(last.said) + "." + String(last.id)
        : null,
  };
}

/**
 * `DELETE /statuses/:id`: the agent itself, on any of its tokens (as it says one), or the Tenant's
 * owners. The repository it named goes first (1), so a failure leaves it listed here and asking again
 * finishes. A repository that's gone holds nothing.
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
  if (status.issue !== null) {
    const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "status", anonymous: true },
      rid: crypto.randomUUID(),
    });
    try {
      await SaidClient.removeFromHome(
        { RepoDomain: context.env.RepoDomain, token },
        status.issue.repoId,
        { homeId: context.entity.tenantId, statusId: id },
        { by: p.id, agentId: status.agentId },
      );
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
    }
  }
  StatusSql.remove(context.sql, id, { by: p.id, at: now });
}

/**
 * The same from the repository whose issue it named, which has judged who asks: 404 for a status that
 * named no issue there, so a repository removes only what was said about it.
 */
function removeFrom(
  context: Tenant.Context,
  id: number,
  from: Status.RemovedFrom,
): void {
  const status = StatusSql.select(context.sql, id);
  if (status?.issue?.repoId !== from.repoId) throw notFound();
  StatusSql.remove(context.sql, id, from);
}

export {
  changeUser,
  clearUser,
  parseUserBody,
  userNow,
  get,
  latest,
  list,
  parseBody,
  remove,
  removeFrom,
  requireAgent,
  requireAll,
  requireWordsOf,
  requireCreator,
  say,
};
