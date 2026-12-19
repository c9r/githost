// Who may call a Tenant route, from the claims verified at its edge. A route either takes service
// claims (requireService, by issuer and purpose) or a principal's seal, and a principal's authority
// here comes from this Tenant's own rows: the person whose Tenant it is, an org's owners and
// members, a repository's admins by the one rule. Site administration isn't sealed (system-design.md,
// claims): an admin's action on repo's state arrives as auth's service claim for purpose `admin`.
import type { Principal as ClaimsPrincipal } from "@githost/lib/claims";
import type * as Directory from "./directory/directory.ts";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import { noGrant, storedGrant } from "./reach/reach-grant.ts";
import * as ReachSql from "./reach/reach-sql.ts";
import type * as Reach from "./reach/reach.ts";
import * as TenantClient from "./tenant-client.ts";
import type * as Tenant from "./tenant.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const forbidden = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

/**
 * The principal the request's seal names, bare or under a service claim `on` it (the route table
 * decides which issuers may carry one), or 401.
 */
function principalOf(access: Tenant.ContextAccess): ClaimsPrincipal {
  const opened = access.opened?.claims;
  const c =
    opened?.kind === "service" && opened.acting.kind === "on"
      ? opened.acting.claims
      : opened;
  if (
    c === undefined ||
    (c.kind !== "user" && c.kind !== "agent" && c.kind !== "connector")
  )
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "This route takes a principal's seal",
    });
  return c;
}

/** Whether the claims are a principal's (a route that also takes service claims branches on it). */
function isPrincipal(access: Tenant.ContextAccess): boolean {
  const c = access.opened?.claims;
  return (
    c !== undefined &&
    (c.kind === "user" || c.kind === "agent" || c.kind === "connector")
  );
}

/**
 * S(api, admin) or S(web, admin): a site administrator, whom that front has asked auth about, acting
 * on an org's people and teams as an owner would (main counted a site administrator as every org's
 * owner). Only the routes that list it in their table take it, and web's only names an owner where
 * none can act, and has a Tenant tell the directory who its owners are.
 */
function isSiteAdmin(access: Tenant.ContextAccess): boolean {
  const o = access.opened;
  return (
    o !== undefined &&
    (o.iss === "api" || o.iss === "web") &&
    o.claims.kind === "service" &&
    o.claims.purpose === "admin"
  );
}

/** A change only an owner makes: an owner's own (requireOwner's write), or a site administrator's. */
function requireOwnerOrAdmin(access: Tenant.ContextAccess): void {
  if (!isSiteAdmin(access)) requireOwner(access, "write");
}

/** A read of the org's people and teams: anyone inside it (requireInside), or a site administrator. */
function requireInsideOrAdmin(access: Tenant.ContextAccess): void {
  if (!isSiteAdmin(access)) requireInside(access);
}

/**
 * The person whose Tenant this is, or an owner of the org whose Tenant it is. A person's connector
 * acts as them (its id is theirs), here as it already does in an org's member rows; what it may
 * change is held apart by requireFullCredential. No route makes an agent an org's owner (only a
 * person owns one), so an agent with an owner's row holds one from before that rule or a restore:
 * it's an owner only as far as ownsAsAgent says too, never by the row alone.
 */
function isOwner(access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean {
  const t = access.context.entity;
  if (t.kind === "User") return p.kind !== "agent" && p.id === t.tenantId;
  if (ReachSql.selectMember(access.context.sql, p.id)?.role !== "owner")
    return false;
  return p.kind !== "agent" || ownsAsAgent(access, p);
}

/**
 * Whether an agent may act with an org's owner rights: its token and grant give
 * `administration: write` on every repository, as the org's other admin acts judge them, and it's
 * capped by its people as its roles are: its person, when a person owns it, and every person in its
 * chain are the org's owners, and there is at least one. A maker who is only a member makes no
 * owner (rev-auth, githost#133).
 */
function ownsAsAgent(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): boolean {
  if (refusalWithin(access, p, null, "administration", "write") !== null)
    return false;
  const { sql, entity } = access.context;
  const people = [
    ...(p.owner === null || p.owner === entity.tenantId ? [] : [p.owner]),
    ...p.chain,
  ].filter((id) => !isAgentId(id));
  return (
    people.length > 0 &&
    people.every((id) => ReachSql.selectMember(sql, id)?.role === "owner")
  );
}

/**
 * The owner, or any member of the org: who may read the Tenant's people and teams, a member's view.
 * An agent is inside an org when its grant and token read every repository (so one narrowed to some
 * doesn't read who's here; a retired or revoked agent's grant reads nothing) and it belongs: the org
 * owns it, or its owner is a person who is an active member now (#64, rev-auth's rule). Every agent
 * in its chain has its owner (auth: an agent makes agents for its own owner only), so the owner
 * answers for the chain's agents; each person in a person's agent's chain (the top) must be an
 * active member too, while a person at the top of an org's chain needn't still be. An agent that is
 * itself a member, with everyone in its chain and its person, is inside as before. Read at the
 * call from this Tenant's rows, never cached.
 */
function isInside(access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean {
  if (isOwner(access, p)) return true;
  const t = access.context.entity;
  if (t.kind === "User") return p.kind === "agent" && p.owner === t.tenantId;
  const { sql } = access.context;
  if (p.kind !== "agent") return ReachSql.selectMember(sql, p.id) !== undefined;
  if (refusalWithin(access, p, null, "metadata", "read") !== null) return false;
  const member = (id: number): boolean =>
    ReachSql.selectMember(sql, id) !== undefined;
  const belongs =
    p.owner === t.tenantId ||
    (p.owner !== null &&
      member(p.owner) &&
      p.chain.every((id) => isAgentId(id) || member(id)));
  if (belongs) return true;
  const owner = p.owner === null ? [] : [p.owner];
  return [p.id, ...p.chain, ...owner].every(member);
}

/**
 * How a principal inside stands here: "owner" as isOwner judges it, else "member". What the
 * members routes tell a caller of itself, so rest needn't find an agent among the member rows.
 */
function standingOf(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): "owner" | "member" {
  return isOwner(access, p) ? "owner" : "member";
}

/**
 * What a principal's token and an acting agent's grant leave it on one repository (or, `repoId`
 * null, org-wide): the repository in both lists, a live grant, and `permission` at `level` in both
 * scopes, as can() bounds a repository's own routes. An org-wide route takes a token and a grant
 * that name every repository. 404 where the repository is outside them (as can() answers), 401 for
 * an expired grant, 403 for a missing permission.
 */
function requireWithin(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
  repoId: number | null,
  permission: string,
  level: "read" | "write",
): void {
  const refused = refusalWithin(access, p, repoId, permission, level);
  if (refused !== null) throw refused;
}

/** requireWithin's refusal, or null where the token and grant allow it. */
function refusalWithin(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
  repoId: number | null,
  permission: string,
  level: "read" | "write",
): HttpError | null {
  const grant = access.grant;
  const lists: (readonly number[] | "all")[] = [];
  const scopes: Readonly<Record<string, "read" | "write">>[] = [];
  if (grant !== null) {
    if (grant.expiresAt !== null && grant.expiresAt <= Date.now())
      return new HttpError({
        status: 401,
        type: "grant-expired",
        message: "This agent's grant has expired",
      });
    lists.push(grant.repos);
    scopes.push(grant.scopes);
  }
  if (p.token !== null) {
    lists.push(p.token.repos);
    scopes.push(p.token.scopes);
  }
  for (const repos of lists)
    if (repos !== "all" && (repoId === null || !repos.includes(repoId)))
      return repoId === null
        ? new HttpError({
            status: 403,
            type: "forbidden",
            message:
              "An org-wide change takes a token and grant for every repository",
          })
        : new HttpError({
            status: 404,
            type: "not-found",
            message: "Not Found",
          });
  // Metadata read comes with reaching a repository, whatever the scopes name, as repo's can()
  // (actions.ts, `token: []`) and GitHub hold it. Org-wide (`repoId` null) that means lists of
  // "all", the only ones the check above lets by: a grant that reaches every repository reads
  // every repository's metadata, so its agent is inside as isInside says (#64).
  if (permission === "metadata" && level === "read") return null;
  for (const scope of scopes) {
    const has = scope[permission];
    if (has === undefined || (level === "write" && has !== "write"))
      return new HttpError({
        status: 403,
        type: "forbidden",
        message: "This token or grant lacks " + permission + ":" + level,
      });
  }
  return null;
}

/**
 * The repositories a principal's token and an acting agent's grant leave it: null for any, else
 * the ids both name. 401 for an expired grant.
 */
function reposWithin(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): readonly number[] | null {
  const refused = refusalWithin(access, p, null, "metadata", "read");
  if (refused?.status === 401) throw refused;
  let ids: readonly number[] | null = null;
  for (const repos of [access.grant?.repos ?? "all", p.token?.repos ?? "all"])
    if (repos !== "all")
      ids = ids === null ? repos : ids.filter((id) => repos.includes(id));
  return ids;
}

/**
 * An invitation is answered on a person's own credential: never an agent (its owner answers for
 * it) and never a fine-grained token, which is narrowed to repositories and can't take on a
 * membership or a grant beyond them (main's ownCredential). 403 otherwise.
 */
function requireOwnCredential(p: ClaimsPrincipal): void {
  if (p.kind === "agent" || p.token !== null)
    forbidden(
      "An invitation is answered by a person signed in, not by an agent or a token",
    );
}

/**
 * A principal's rank on a repository as a read of it judges: the least over it and its chain, and
 * 0 where its token or grant doesn't reach the repository's metadata (as can() reads a
 * repository's routes). `public` counts a public repository as read; `direct` counts direct grants.
 */
function rankWithin(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
  repoId: number,
  opts: { readonly public: boolean; readonly direct: boolean },
): number {
  if (refusalWithin(access, p, repoId, "metadata", "read") !== null) return 0;
  return ReachSql.chainRankOn(
    access.context.sql,
    repoId,
    [p.id, ...p.chain],
    opts,
  );
}

/**
 * An owner, or 403 (404 when the principal isn't inside at all, so the Tenant's existence stays
 * private). A change (`write`) is the owner's own act, on a full credential: never a fine-grained
 * token or a connector, as main's fineGrainedWrite refused every org-level write. A read takes a
 * token and grant for every repository, with administration:read.
 */
function requireOwner(
  access: Tenant.ContextAccess,
  level: "read" | "write",
): ClaimsPrincipal {
  const p = principalOf(access);
  if (isOwner(access, p)) {
    if (level === "write") requireFullCredential(p);
    else requireWithin(access, p, null, "administration", "read");
    return p;
  }
  if (!isInside(access, p)) return notFound();
  return forbidden("Only an owner may do this");
}

/**
 * Whether a principal maintains team `teamId` here: its own row on that same team says `maintainer`,
 * so a maintainer of one team has nothing over another. A person's row is enough (a row stands only
 * while they're the org's member). An agent holds no such row (putTeamMember refuses one: agents work
 * through grants, never teams) and maintains a team only as ownsAsAgent lets one own: its
 * token and grant give `administration: write` on every repository, and every person it answers to
 * (its person, when a person owns it, and each person in its chain), at least one, maintains that
 * team too or owns the org. So no row makes an agent a maintainer where its people couldn't act so.
 */
function maintainsTeam(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
  teamId: number,
): boolean {
  const { sql, entity } = access.context;
  if (entity.kind !== "Organization") return false;
  const maintains = (id: number): boolean =>
    ReachSql.selectTeamMemberRole(sql, teamId, id) === "maintainer";
  if (p.kind !== "agent") return maintains(p.id);
  if (refusalWithin(access, p, null, "administration", "write") !== null)
    return false;
  const people = [
    ...(p.owner === null || p.owner === entity.tenantId ? [] : [p.owner]),
    ...p.chain,
  ].filter((id) => !isAgentId(id));
  return (
    people.length > 0 &&
    people.every(
      (id) => ReachSql.selectMember(sql, id)?.role === "owner" || maintains(id),
    )
  );
}

/**
 * A change to team `teamId`'s members, their roles or its name: an owner's (requireOwner's write), or
 * a maintainer's of that same team (maintainsTeam), each on their own full credential. Which of the
 * two it is, so a change can ask more of a maintainer. 403 for anyone else inside, 404 outside. Never
 * the team's deletion or its repository grants, which stay requireOwner's.
 */
function requireTeamManager(
  access: Tenant.ContextAccess,
  teamId: number,
): "owner" | "maintainer" {
  const p = principalOf(access);
  if (isOwner(access, p)) {
    requireFullCredential(p);
    return "owner";
  }
  if (maintainsTeam(access, p, teamId)) {
    requireFullCredential(p);
    return "maintainer";
  }
  if (!isInside(access, p)) return notFound();
  return forbidden("Only an owner or a maintainer of this team may do this");
}

/**
 * The principal acts on its own full credential: a session or a full token, never a fine-grained
 * token or a connector (main's fineGrainedWrite and connectors' /mcp-only reach). 403 otherwise.
 */
function requireFullCredential(p: ClaimsPrincipal): void {
  if (p.token !== null || p.kind === "connector")
    forbidden(
      "This takes your own full credential, not a fine-grained token or a connector",
    );
}

function requireInside(access: Tenant.ContextAccess): ClaimsPrincipal {
  const p = principalOf(access);
  if (!isInside(access, p)) return notFound();
  return p;
}

/** A repository admin here by the one rule (an owner is one), or 403/404: a change to its reach. */
function requireRepoAdmin(
  access: Tenant.ContextAccess,
  repoId: number,
): ClaimsPrincipal {
  return requireRepoRole(access, repoId, "admin", "write");
}

/** A read of a repository's grants for its export: a repository admin's, or a site administrator's. */
function requireRepoAdminOrSite(
  access: Tenant.ContextAccess,
  repoId: number,
): void {
  if (!isSiteAdmin(access)) requireRepoAdmin(access, repoId);
}

/** A repository maintainer or admin here by the one rule (an owner is both), or 403/404: a read of its reach. */
function requireRepoMaintainer(
  access: Tenant.ContextAccess,
  repoId: number,
): ClaimsPrincipal {
  return requireRepoRole(access, repoId, "maintain", "read");
}

/**
 * At least `role` on a repository here, or 403/404: within the principal's token and its grant
 * (requireWithin, `administration` at `level`), then by the one rule, the lowest over the principal
 * and every link of its chain, as GET /reach/role ranks it (an owner has every role; an agent the
 * org owns is capped by whoever made it).
 */
function requireRepoRole(
  access: Tenant.ContextAccess,
  repoId: number,
  role: Reach.Role,
  level: "read" | "write",
): ClaimsPrincipal {
  const p = principalOf(access);
  requireWithin(access, p, repoId, "administration", level);
  if (isOwner(access, p)) return p;
  const rank = ReachSql.chainRankOn(
    access.context.sql,
    repoId,
    [p.id, ...p.chain],
    { public: true, direct: true },
  );
  if (rank === 0) return notFound();
  if (rank < ReachSql.rankOf(role))
    return forbidden(
      role === "admin"
        ? "Only a repository admin may do this"
        : "Only a repository maintainer or admin may do this",
    );
  return p;
}

/**
 * Who a directory read is for: a principal's seal, bare or under a front's service claim, is that
 * principal with its chain, grant and token; a service acting for an id is Account's own listing,
 * which reads every repository; anyone else (signed out, a job) reads what's public.
 */
function readerOf(access: Tenant.ContextAccess): Directory.Reader {
  const c = access.opened?.claims;
  const sealed =
    c?.kind === "service" && c.acting.kind === "on" ? c.acting.claims : c;
  if (
    sealed !== undefined &&
    (sealed.kind === "user" ||
      sealed.kind === "agent" ||
      sealed.kind === "connector")
  )
    return {
      kind: "account",
      accounts: [sealed.id, ...sealed.chain],
      grant: access.grant,
      tokenRepos:
        sealed.token === null || sealed.token.repos === "all"
          ? null
          : sealed.token.repos,
      tokenScopes: sealed.token?.scopes ?? null,
    };
  if (c?.kind === "service" && c.acting.kind === "for") return { kind: "all" };
  return { kind: "public" };
}

/** An agent's grant at its home: the version, the grant (null: unrestricted), and its stop (null: none). */
interface HomeGrant {
  readonly version: number;
  readonly grant: Reach.AgentGrant | null;
  readonly stopped: Reach.AgentStop | null;
}

/** The grant of an agent homed here, from this Tenant's rows; none (or one unreadable) is 403 `no-grant`. */
function heldGrant(context: Tenant.Context, accountId: number): HomeGrant {
  const row = ReachSql.selectGrant(context.sql, accountId);
  const grant = row === undefined ? undefined : storedGrant(row.limits);
  if (row === undefined || grant === undefined) return noGrant();
  return { version: row.version, grant, stopped: row.stopped };
}

/**
 * An agent's grant, from this Tenant's rows when it's the agent's home, else from the home's
 * `GET /reach/grants/:accountId` (one Tenant → Tenant call, repo's own seal). An agent whose home
 * holds no grant row (or one that doesn't parse) is refused, 403 `no-grant`: auth delivers every
 * agent's grant at its construction, so a missing row is never read as unrestricted.
 */
async function homeGrant(
  context: Tenant.Context,
  accountId: number,
  homeId: number,
): Promise<HomeGrant> {
  if (homeId === context.entity.tenantId) {
    return heldGrant(context, accountId);
  }
  const home: Tenant.Ref = { tenantId: homeId };
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "authorize", for: accountId },
    rid: crypto.randomUUID(),
  });
  try {
    const answer = await TenantClient.grant(
      { TenantDomain: context.env.TenantDomain, token },
      home,
      accountId,
    );
    return {
      version: answer.version,
      grant: answer.grant,
      stopped: answer.stopped,
    };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return noGrant();
    throw error;
  }
}

export type { HomeGrant };
export {
  forbidden,
  heldGrant,
  homeGrant,
  isInside,
  standingOf,
  rankWithin,
  reposWithin,
  refusalWithin,
  isOwner,
  maintainsTeam,
  ownsAsAgent,
  isPrincipal,
  isSiteAdmin,
  notFound,
  principalOf,
  readerOf,
  requireFullCredential,
  requireInside,
  requireInsideOrAdmin,
  requireOwnCredential,
  requireOwner,
  requireOwnerOrAdmin,
  requireRepoAdmin,
  requireRepoAdminOrSite,
  requireRepoMaintainer,
  requireTeamManager,
  requireWithin,
};
