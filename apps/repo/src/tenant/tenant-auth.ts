// Who may call a Tenant route, from the claims verified at its edge. A route either takes service
// claims (requireService, by issuer and purpose) or a principal's seal, and a principal's authority
// here comes from this Tenant's own rows: the person whose Tenant it is, an org's owners and
// members, a repository's admins by the one rule. Site administration isn't sealed (system-design.md,
// claims): an admin's action on repo's state arrives as auth's service claim for purpose `admin`.
import type { Principal as ClaimsPrincipal } from "@githost/lib/claims";
import type * as Directory from "./directory/directory.ts";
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

/** The person whose Tenant this is, or an owner of the org whose Tenant it is. */
function isOwner(access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean {
  const t = access.context.entity;
  if (t.kind === "User") return p.kind === "user" && p.id === t.tenantId;
  return ReachSql.selectMember(access.context.sql, p.id)?.role === "owner";
}

/** The owner, or any member of the org: who may read the Tenant's people and teams. */
function isInside(access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean {
  if (isOwner(access, p)) return true;
  const t = access.context.entity;
  if (t.kind === "User") return p.kind === "agent" && p.owner === t.tenantId;
  return ReachSql.selectMember(access.context.sql, p.id) !== undefined;
}

/** An owner, or 403 (404 when the principal isn't inside at all, so the Tenant's existence stays private). */
function requireOwner(access: Tenant.ContextAccess): ClaimsPrincipal {
  const p = principalOf(access);
  if (isOwner(access, p)) return p;
  if (!isInside(access, p)) return notFound();
  return forbidden("Only an owner may do this");
}

function requireInside(access: Tenant.ContextAccess): ClaimsPrincipal {
  const p = principalOf(access);
  if (!isInside(access, p)) return notFound();
  return p;
}

/** A repository admin here by the one rule (an owner is one), or 403/404. */
function requireRepoAdmin(
  access: Tenant.ContextAccess,
  repoId: number,
): ClaimsPrincipal {
  return requireRepoRole(access, repoId, "admin");
}

/** A repository maintainer or admin here by the one rule (an owner is both), or 403/404. */
function requireRepoMaintainer(
  access: Tenant.ContextAccess,
  repoId: number,
): ClaimsPrincipal {
  return requireRepoRole(access, repoId, "maintain");
}

/** At least `role` on a repository here by the one rule (an owner has every role), or 403/404. */
function requireRepoRole(
  access: Tenant.ContextAccess,
  repoId: number,
  role: Reach.Role,
): ClaimsPrincipal {
  const p = principalOf(access);
  if (isOwner(access, p)) return p;
  const rank = ReachSql.rankOn(access.context.sql, repoId, p.id, {
    public: true,
    direct: true,
  });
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
    };
  if (c?.kind === "service" && c.acting.kind === "for") return { kind: "all" };
  return { kind: "public" };
}

/** An agent's grant at its home: the version, and the grant (null: unrestricted). */
interface HomeGrant {
  readonly version: number;
  readonly grant: Reach.AgentGrant | null;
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
    const row = ReachSql.selectGrant(context.sql, accountId);
    const grant = row === undefined ? undefined : storedGrant(row.limits);
    if (row === undefined || grant === undefined) return noGrant();
    return { version: row.version, grant };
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
    return { version: answer.version, grant: answer.grant };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return noGrant();
    throw error;
  }
}

export type { HomeGrant };
export {
  forbidden,
  homeGrant,
  isInside,
  isOwner,
  isPrincipal,
  notFound,
  principalOf,
  readerOf,
  requireInside,
  requireOwner,
  requireRepoAdmin,
  requireRepoMaintainer,
};
