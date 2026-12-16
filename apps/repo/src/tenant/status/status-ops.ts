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
// A status that names an issue is also read by whoever reads that repository, from the copy the
// front delivers there (said/). Removing one empties the words in both places.
//
// Only remove() and answeredFrom() make a call (1 each). Either can be asked again: the second
// time does what the first didn't.
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as SaidClient from "../../said/said-client.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import { isInt, isObject, isStr, isStrs, type Json } from "../tenant-parse.ts";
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

function parseIssueBody(value: unknown): Status.Issue | null {
  if (value === null) return null;
  if (isObject(value) && isStr(value.repo) && isInt(value.repoId)) {
    const { repoId, repo, number, path } = value;
    const written =
      isInt(number) && path === undefined
        ? repo + "#" + String(number)
        : isStr(path) && number === undefined
          ? repo + ":" + path
          : "";
    const issue = Status.parseIssue(written);
    if (issue !== undefined) return { ...issue, repoId };
  }
  throw invalid(
    'issue: {"repoId", "repo": "owner/name", "number"} or {"repoId", "repo", "path"}',
  );
}

/** `POST /statuses`'s body: 422 saying what's too long, so the agent can say it shorter. */
function parseBody(body: Json): Status.Def {
  if (!isStr(body.text) || line(body.text) === "")
    throw invalid("text: a sentence saying what you're on");
  const text = line(body.text);
  if (text.length > Status.MAX_TEXT)
    throw invalid(
      "text: at most " +
        String(Status.MAX_TEXT) +
        " characters; this is " +
        String(text.length),
    );
  if (!isStrs(body.assuming)) throw invalid("assuming: a list of sentences");
  const assuming = body.assuming.map(line).filter((a) => a !== "");
  if (assuming.length > Status.MAX_ASSUMING)
    throw invalid(
      "assuming: at most " +
        String(Status.MAX_ASSUMING) +
        ", the ones that would change the work most",
    );
  const long = assuming.find((a) => a.length > Status.MAX_BELIEF);
  if (long !== undefined)
    throw invalid(
      "assuming: at most " +
        String(Status.MAX_BELIEF) +
        " characters each, one belief each; one is " +
        String(long.length),
    );
  return { text, issue: parseIssueBody(body.issue), assuming };
}

/** `POST /statuses/settled`'s body: {settle: [{status, n, as, how}]}, at most MAX_ASSUMING. */
function parseSettles(body: Json): Status.Settle[] {
  const { settle } = body;
  if (
    !Array.isArray(settle) ||
    settle.length === 0 ||
    settle.length > Status.MAX_ASSUMING
  )
    throw invalid(
      "settle: a list of 1 to " +
        String(Status.MAX_ASSUMING) +
        " {status, n, as, how}",
    );
  return settle.map((one: unknown) => {
    if (typeof one !== "object" || one === null || Array.isArray(one))
      throw invalid("settle: each {status, n, as, how}");
    return parseSettle(Object.fromEntries(Object.entries(one)));
  });
}

function parseSettle(body: Json): Status.Settle {
  const { status, n, as, how } = body;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 1)
    throw invalid("status: the status's id");
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1)
    throw invalid("n: which belief, from 1");
  const found = Status.SETTLED_AS.find((a) => a === as);
  if (found === undefined)
    throw invalid("as: confirmed, wrong, or moot (no longer relevant)");
  if (how !== undefined && how !== null && !isStr(how))
    throw invalid("how: a sentence saying how you know");
  const said = isStr(how) ? line(how) : "";
  if (said.length > Status.MAX_HOW)
    throw invalid(
      "how: at most " +
        String(Status.MAX_HOW) +
        " characters; this is " +
        String(said.length),
    );
  return { status, n, as: found, how: said === "" ? null : said };
}

/** `PUT /statuses/:id/answered`'s body. */
function parseAnswered(body: Json): Status.AnsweredFrom {
  const { repoId, agentId, n, answer } = body;
  if (isInt(repoId) && isInt(agentId) && isInt(n)) {
    const guess = { repoId, agentId, n };
    if (answer === null) return { ...guess, answer };
    if (isObject(answer) && isInt(answer.at)) {
      const { at, byId } = answer;
      return {
        ...guess,
        answer: { at, byId: isInt(byId) ? byId : null },
      };
    }
  }
  throw invalid("repoId, agentId, n, and answer: {at, byId} or null");
}

/** `POST /statuses`: the agent acting says what it's on, at its own home. */
function say(
  access: Tenant.ContextAccess,
  def: Status.Def,
  now: number,
): Status.Said {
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
 * `POST /statuses/settled`: the agent that said some statuses says how beliefs of theirs turned out.
 * 404, and none kept, when one is anyone else's, removed, or without that belief.
 */
function settle(
  access: Tenant.ContextAccess,
  settles: readonly Status.Settle[],
  now: number,
): Status.Val[] {
  const none = (s: Status.Settle | undefined) =>
    new HttpError({
      status: 404,
      type: "not-found",
      message:
        s === undefined
          ? "Only an agent settles its beliefs"
          : "No status " +
            String(s.status) +
            " of yours with a belief " +
            String(s.n),
    });
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "agent") throw none(undefined);
  TenantAuth.reposWithin(access, p);
  const done = StatusSql.settle(access.context.sql, p.id, settles, now);
  if ("refused" in done) throw none(done.refused);
  return done.settled;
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
  const earlier = StatusSql.selectEarlier(sql, said);
  const acted =
    q.repoId === null
      ? new Map<number, number>()
      : ViewsSql.selectActedIn(sql, page, q.repoId, now - RetentionOps.KEEP_MS);
  return {
    agents: page.map((agentId) => ({
      agentId,
      status: said.get(agentId) ?? null,
      earlier: earlier.get(agentId) ?? null,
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

/**
 * Whether a repository's word counts about an agent's guess: a decision file there can name any
 * agent's. It's the one whose issue the status named, or one this Tenant owns, or the answer is from
 * someone the agent answers to, as githost saw them push it. One that answered before is heard
 * taking it back.
 */
function counts(
  context: Tenant.Context,
  status: Status.Val,
  from: Status.AnsweredFrom,
): boolean {
  const { sql, entity } = context;
  if (
    status.issue?.repoId === from.repoId ||
    DirectorySql.selectRepo(sql, from.repoId) !== undefined
  )
    return true;
  if (from.answer === null) return true;
  const { byId } = from.answer;
  return (
    byId !== null &&
    (byId === entity.tenantId ||
      (DirectorySql.selectChain(sql, status.agentId) ?? []).includes(byId))
  );
}

/**
 * `PUT /statuses/:id/answered` from a repository: the answer it holds to one of the status's guesses,
 * or none any more. 404 where its word doesn't count (counts), as for a status that isn't here. The
 * repository whose issue the status named is told too (1), unless it's the one saying so: that an
 * answer is held elsewhere, and when. A repeat tells it again, so a failure there is mended by asking
 * again.
 */
async function answeredFrom(
  context: Tenant.Context,
  id: number,
  from: Status.AnsweredFrom,
): Promise<void> {
  const { sql, entity } = context;
  const status = StatusSql.select(sql, id);
  if (
    status === undefined ||
    status.agentId !== from.agentId ||
    !counts(context, status, from)
  )
    throw notFound();
  context.storage.transactionSync(() => {
    StatusSql.markAnswered(sql, status, from);
  });
  const issueRepoId = status.issue?.repoId ?? null;
  if (issueRepoId === null || issueRepoId === from.repoId) return;
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "status", anonymous: true },
    rid: crypto.randomUUID(),
  });
  try {
    await SaidClient.answeredFromHome(
      { RepoDomain: context.env.RepoDomain, token },
      issueRepoId,
      { homeId: entity.tenantId, statusId: id },
      {
        agentId: from.agentId,
        n: from.n,
        // A removed status keeps no marks: what its repeats say is the answer just given.
        at:
          status.removed !== null
            ? (from.answer?.at ?? null)
            : StatusSql.answeredElsewhere(
                sql,
                { status: id, n: from.n },
                issueRepoId,
              ),
      },
    );
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404)) throw error;
  }
}

export {
  answeredFrom,
  get,
  latest,
  list,
  parseAnswered,
  parseBody,
  remove,
  removeFrom,
  requireAgent,
  requireAll,
  requireCreator,
  parseSettles,
  say,
  settle,
};
