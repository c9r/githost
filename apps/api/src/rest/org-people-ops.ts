// An organization's people and teams at main's paths (the gateway's api/orgs.ts and api.ts), which
// scripts/backup.ts's accounts half reads and restores (program tests/parity/backup.ts B-26..B-30):
//
//   GET  /api/orgs/:org/members?after=<login>&limit=     → [{login, role}]   (members; B-27)
//   GET  /api/orgs/:org/teams?after=<slug>&limit=        → [{slug, name, members}]   (members; B-28)
//   GET  /api/orgs/:org/teams/:slug/members?after=&limit= → [{login}]   (members)
//   POST /api/orgs/:org/teams {name, slug?}              → 201 {slug, name}   (owners; B-29)
//   PUT  /api/orgs/:org/teams/:slug/members/:login       → {slug, login}   (owners; B-30)
//   PUT  /api/admin/orgs/:org/members/:login {role}      → {login, role, restore: true}   (B-26)
//
// Over the org's Tenant (`/reach/*`), as /api/v3's org routes are. A site administrator counts as
// every org's owner, as on main: when the caller isn't a member (or, for a change, an owner), auth
// is asked once whether they're an administrator, and the Tenant is then called on api's
// S(api, admin) for them instead of their seal; its routes take that claim for these reads and
// changes only. Anyone else outside the org gets 404, a member asking for an owner's change 403.
// The instance's scheduled backup reads as its site administrator (admin/instance-export.ts): the
// three lists, on S(api, admin) for them, with neither the membership nor auth asked again.
//
// A page is at most 100 (the Tenant's page), by id; `after` names the last row of the page before
// by login or slug, as main's did, and a full page links the next as main's did.
//
// Subrequests (beyond the caller's): the org and any login named, in one directory read (1); the
// caller's standing (Tenant membersWhich, 1); auth's site-admin (1, only for someone outside); a
// team's slug to its id (Tenant teamsWhich, 1, where a slug is named); the Tenant's read or write
// (1); the page's names (directory, 1, for a list of people). ROUTE_CALLS has each route's.
import { checkSiteAdmin } from "@githost/auth/service-client";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  primary,
  reads,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Principal } from "@githost/lib/claims";
import { namesOf } from "@githost/rest/names";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "../admin/admin-ops.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  depsFor,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

/** Each route's subrequests beyond the caller's (routes.ts adds CALLER_CALLS). */
const ROUTE_CALLS = {
  members: 5,
  teams: 5,
  teamMembers: 6,
  createTeam: 4,
  addTeamMember: 5,
  restoreMember: 3,
  auditLog: 4,
} as const;

/** The largest page: the Tenant's. */
const MAX_PAGE = 100;
/** The longest login or slug asked for (main's): an agent's `owner/name` is never a member. */
const MAX_NAME = 100;
/** A team's slug as the Tenant keeps it. */
const TEAM_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

const fail = (status: number, message: string): never => {
  throw new HttpError({
    status,
    type:
      status === 400 ? "contract" : status === 404 ? "not-found" : "forbidden",
    message,
  });
};

/** `?limit=`: 100 when unset or 0, at most 100 (main's ceiling was 500; the Tenant's page is 100). */
function limitOf(url: URL): number {
  const raw = url.searchParams.get("limit");
  if (raw === null || raw === "") return MAX_PAGE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0)
    return fail(400, "limit must be a whole number");
  return n === 0 ? MAX_PAGE : Math.min(n, MAX_PAGE);
}

/** `?after=`: the login or slug the page before ended with; null when absent. */
function afterOf(url: URL): string | null {
  const a = url.searchParams.get("after");
  return a === null || a === "" ? null : a;
}

/** The page, with main's `Link: <…?after=<the last>&limit=>; rel="next"` when there's more. */
function pageOf(
  url: URL,
  rows: readonly unknown[],
  last: string | undefined,
  more: boolean,
  limit: number,
): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (more && last !== undefined) {
    const next = new URL(url);
    next.searchParams.set("after", last);
    next.searchParams.set("limit", String(limit));
    headers.set("Link", `<${next.pathname}${next.search}>; rel="next"`);
  }
  return new Response(JSON.stringify(rows), { headers });
}

interface Named {
  readonly id: number;
  readonly login: string;
  readonly type: string;
  readonly retired: boolean;
}

/**
 * The org and the logins asked, in one read of the directory's primary (a restore reads what it
 * has just written): 404 for no such organization. Each login asked is looked up case-insensitively,
 * a renamed one through its redirect.
 */
async function orgAnd(
  call: RestCall,
  org: string,
  logins: readonly string[],
): Promise<{
  readonly org: Named;
  readonly named: ReadonlyMap<string, Named>;
}> {
  if (org === "" || org.length > MAX_NAME)
    return fail(404, "no such organization");
  const asked = logins.filter((l) => l !== "" && l.length <= MAX_NAME);
  const [rows, agents] = await primary(reads(call.env.directory), [
    accountsByLoginsQuery([org, ...asked.filter((l) => !l.includes("/"))]),
    agentsByLoginsQuery(asked),
  ] as const);
  const named = new Map<string, Named>();
  for (const g of agents)
    named.set(g.asked, {
      id: g.id,
      login: g.owner + "/" + g.name,
      type: "Bot",
      retired: false,
    });
  for (const r of rows)
    named.set(r.asked, {
      id: r.id,
      login: r.login,
      type: r.type,
      retired: r.retired_at !== null,
    });
  const o = named.get(org.toLowerCase());
  if (o?.type !== "Organization") return fail(404, "no such organization");
  return { org: o, named };
}

/** Who the caller is to the org: its owner, a member, a site administrator, or no one. */
type Standing = "owner" | "member" | "admin" | null;

/** The Tenant as the caller: their seal, or S(api, admin) for an administrator outside the org. */
type TenantAccess = Parameters<typeof TenantClient.members>[0];

/**
 * The caller's standing in `orgId`, enough for `need`: the Tenant's word (membersWhich on their
 * seal; outside, it answers 404), then, short of `need`, auth's word on a person's own full
 * credential that they're a site administrator. With the Tenant access to act with.
 */
async function standingOf(
  call: RestCall,
  caller: RestCaller,
  orgId: number,
  need: "member" | "owner",
): Promise<{ readonly standing: Standing; readonly tenant: TenantAccess }> {
  const own: TenantAccess = {
    TenantDomain: call.env.TenantDomain,
    token: caller.seal,
  };
  // The scheduled backup (admin/instance-export.ts): its administrator, confirmed already, for a
  // read; no one for a change, which it never asks for.
  if (caller.instanceExport !== undefined)
    return need === "member"
      ? {
          standing: "admin",
          tenant: await adminTenant(
            call,
            caller,
            caller.instanceExport.adminId,
          ),
        }
      : { standing: null, tenant: own };
  const p = caller.principal;
  if (p === undefined) return { standing: null, tenant: own };
  let standing: Standing = null;
  try {
    const which = await TenantClient.membersWhich(
      own,
      { tenantId: orgId },
      { ids: [p.id] },
    );
    standing = which.owners.includes(p.id)
      ? "owner"
      : which.members.includes(p.id)
        ? "member"
        : null;
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
  if (standing === "owner" || (need === "member" && standing === "member"))
    return { standing, tenant: own };
  if (!(await isSiteAdmin(call, caller, p))) return { standing, tenant: own };
  return { standing: "admin", tenant: await adminTenant(call, caller, p.id) };
}

/** auth's word that a person on their own full credential is a site administrator (1 call). */
async function isSiteAdmin(
  call: RestCall,
  caller: RestCaller,
  p: Principal,
): Promise<boolean> {
  if (p.kind !== "user" || p.token !== null) return false;
  try {
    await checkSiteAdmin({
      AuthService: call.env.AuthService,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "admin",
          acting: { kind: "for", id: p.id },
          rid: caller.rid,
        },
        caller.now,
      ),
    });
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return false;
    throw error;
  }
}

/** The Tenant on S(api, admin) for administrator `id`. */
async function adminTenant(
  call: RestCall | AdminCall,
  caller: { readonly rid: string; readonly now: number },
  id: number,
): Promise<TenantAccess> {
  return {
    TenantDomain: call.env.TenantDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "admin",
        acting: { kind: "for", id },
        rid: caller.rid,
      },
      caller.now,
    ),
  };
}

/** GitHub's words to a caller who may not read an organization's audit log. */
const AUDIT_REFUSED = "Must have admin rights to Repository.";

/** 404 outside the org; 403 for a member asking for an owner's change (main's manage()). */
function requireStanding(standing: Standing, need: "member" | "owner"): void {
  if (standing === null) fail(404, "no such organization");
  if (need === "owner" && standing === "member")
    fail(403, "organization owners only");
}

/** A team's id by slug (Tenant teamsWhich), or undefined. */
async function teamIdOf(
  tenant: TenantAccess,
  orgId: number,
  slug: string,
): Promise<number | undefined> {
  const { teams } = await TenantClient.teamsWhich(
    tenant,
    { tenantId: orgId },
    { slugs: [slug] },
  );
  return teams.find((t) => t.slug === slug)?.teamId;
}

/** @route GET /api/orgs/:org/members */
async function getMembers(call: RestCall, org: string): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const limit = limitOf(call.url);
  const after = afterOf(call.url);
  const o = await orgAnd(call, org, after === null ? [] : [after]);
  const { standing, tenant } = await standingOf(
    call,
    caller,
    o.org.id,
    "member",
  );
  requireStanding(standing, "member");
  const from = after === null ? 0 : o.named.get(after.toLowerCase())?.id;
  if (from === undefined) return pageOf(call.url, [], undefined, false, limit);
  const answer = await TenantClient.members(
    tenant,
    { tenantId: o.org.id },
    { after: from, limit, role: null },
  );
  const deps = await depsFor(call, caller);
  const { accounts } = await namesOf(
    deps,
    [],
    answer.members.map((m) => m.accountId),
  );
  const rows: { readonly login: string; readonly role: string }[] = [];
  for (const m of answer.members) {
    const a = accounts.get(m.accountId);
    if (a !== undefined) rows.push({ login: a.login, role: m.role });
  }
  const lastId = answer.members.at(-1)?.accountId;
  return pageOf(
    call.url,
    rows,
    lastId === undefined ? undefined : accounts.get(lastId)?.login,
    answer.next !== null,
    limit,
  );
}

/** `?what=` and `?why=`: a short fixed word (Audit.What, Audit.Why), or null when absent. */
function wordOf(url: URL, name: string): string | null {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  return /^[a-z][a-z-]{0,39}$/.test(v)
    ? v
    : fail(400, name + " is a short word, as role or repository-made");
}

/** `?before=`: the `_document_id` the page before ended with; null when absent. */
function beforeOf(url: URL): number | null {
  const raw = url.searchParams.get("before");
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0
    ? n
    : fail(400, "before is a _document_id from the page before");
}

/**
 * @route GET /api/v3/orgs/:org/audit-log
 * GitHub's route: the org's audit log, newest first, for its owners and site administrators (403
 * for anyone else, 401 signed out). `?per_page=≤100&before=<_document_id>&what=&why=`, Link-paged with
 * `before`. Each entry in GitHub's keys where it has them (`@timestamp`, `_document_id`, `action`,
 * `actor`, `org`, `repo`, `user`) and githost's whole entry as `entry` (the notebook audit-log.md
 * says each key): `action` is its `what`, `why` what it followed from (`repository-made`).
 */
async function getAuditLog(call: RestCall, org: string): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const perPage = call.url.searchParams.get("per_page");
  const limit =
    perPage === null || perPage === ""
      ? 30
      : Number.isInteger(Number(perPage)) && Number(perPage) > 0
        ? Math.min(Number(perPage), MAX_PAGE)
        : fail(400, "per_page must be a whole number");
  const o = await orgAnd(call, org, []);
  const { standing, tenant } = await standingOf(
    call,
    caller,
    o.org.id,
    "owner",
  );
  // As GitHub: the organization is there for anyone to see, so a caller who may not read its log
  // is told why (403), and one signed out to sign in (401), never that it doesn't exist.
  if (standing === null || standing === "member") {
    if (caller.principal === undefined && caller.instanceExport === undefined)
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "Requires authentication",
      });
    fail(403, AUDIT_REFUSED);
  }
  const page = await TenantClient.auditLog(
    tenant,
    { tenantId: o.org.id },
    {
      before: beforeOf(call.url),
      limit,
      what: wordOf(call.url, "what"),
      why: wordOf(call.url, "why"),
    },
  );
  const rows = page.entries.map(
    ({ seq, origin, entry, names, teams, repository }) => {
      const nameOf = (id: number | undefined): string | null =>
        id === undefined
          ? null
          : (names.find((n) => n.id === id)?.name ?? null);
      const userId =
        entry.who?.kind === "account"
          ? Number(entry.who.id)
          : entry.on.kind === "account" || entry.on.kind === "agent"
            ? Number(entry.on.id)
            : undefined;
      const teamId =
        entry.who?.kind === "team"
          ? Number(entry.who.id)
          : entry.on.kind === "team"
            ? Number(entry.on.id)
            : undefined;
      const teamSlug = teams.find((t) => t.id === teamId)?.name;
      return {
        "@timestamp": entry.at,
        _document_id: String(seq),
        action: entry.what,
        why: entry.from?.why ?? null,
        actor: nameOf(entry.by?.id),
        actor_id: entry.by?.id ?? null,
        org: o.org.login,
        org_id: o.org.id,
        repo: repository === null ? null : o.org.login + "/" + repository,
        repo_id: entry.on.kind === "repository" ? Number(entry.on.id) : null,
        user: nameOf(userId),
        user_id: userId ?? null,
        // GitHub's key: the team as `org/slug`.
        team: teamSlug === undefined ? null : o.org.login + "/" + teamSlug,
        created_at: entry.at,
        // Where it was written: null for the org's own, else the object that sent it (`r7`, `a12`).
        origin,
        entry,
      };
    },
  );
  const headers = new Headers({ "Content-Type": "application/json" });
  if (page.next !== null) {
    const next = new URL(call.url);
    next.searchParams.set("before", String(page.next));
    next.searchParams.set("per_page", String(limit));
    headers.set("Link", `<${next.toString()}>; rel="next"`);
  }
  return new Response(JSON.stringify(rows), { headers });
}

/** @route GET /api/orgs/:org/teams */
async function getTeams(call: RestCall, org: string): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const limit = limitOf(call.url);
  const after = afterOf(call.url);
  const o = await orgAnd(call, org, []);
  const { standing, tenant } = await standingOf(
    call,
    caller,
    o.org.id,
    "member",
  );
  requireStanding(standing, "member");
  const from = after === null ? 0 : await teamIdOf(tenant, o.org.id, after);
  if (from === undefined) return pageOf(call.url, [], undefined, false, limit);
  const answer = await TenantClient.teams(
    tenant,
    { tenantId: o.org.id },
    { after: from, limit },
  );
  const rows = answer.teams.map((t) => ({
    slug: t.slug,
    name: t.name,
    members: t.members,
  }));
  return pageOf(call.url, rows, rows.at(-1)?.slug, answer.next !== null, limit);
}

/** @route GET /api/orgs/:org/teams/:slug/members */
async function getTeamMembers(
  call: RestCall,
  org: string,
  slug: string,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const limit = limitOf(call.url);
  const after = afterOf(call.url);
  const o = await orgAnd(call, org, after === null ? [] : [after]);
  const { standing, tenant } = await standingOf(
    call,
    caller,
    o.org.id,
    "member",
  );
  requireStanding(standing, "member");
  const teamId = await teamIdOf(tenant, o.org.id, slug);
  if (teamId === undefined) return fail(404, "no such team");
  const from = after === null ? 0 : o.named.get(after.toLowerCase())?.id;
  if (from === undefined) return pageOf(call.url, [], undefined, false, limit);
  const answer = await TenantClient.teamMembers(
    tenant,
    { tenantId: o.org.id },
    teamId,
    { after: from, limit },
  );
  const deps = await depsFor(call, caller);
  const { accounts } = await namesOf(deps, [], answer.accountIds);
  // Each with their role on the team, so a backup restores a maintainer as one.
  const rows: { readonly login: string; readonly role: string }[] = [];
  for (const { accountId, role } of answer.members) {
    const a = accounts.get(accountId);
    if (a !== undefined) rows.push({ login: a.login, role });
  }
  return pageOf(
    call.url,
    rows,
    rows.at(-1)?.login,
    answer.next !== null,
    limit,
  );
}

/** A team's name: 1–100 characters (main's str(v.name, "name", 100)). */
function teamNameOf(v: unknown): string {
  return typeof v === "string" && v.trim() !== "" && v.length <= MAX_NAME
    ? v
    : fail(400, "name must be 1 to 100 characters");
}

/** A team's slug: the one given, else the name's (main's slugify); 400 when it isn't one. */
function teamSlugOf(v: unknown, name: string): string {
  if (v !== undefined && v !== null && typeof v !== "string")
    return fail(400, "slug must be a string");
  const slug =
    typeof v === "string"
      ? v
      : name
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, MAX_NAME);
  return TEAM_SLUG.test(slug) ? slug : fail(400, "invalid slug");
}

/** @route POST /api/orgs/:org/teams */
async function postTeam(call: RestCall, org: string): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const o = await orgAnd(call, org, []);
  const { standing, tenant } = await standingOf(
    call,
    caller,
    o.org.id,
    "owner",
  );
  requireStanding(standing, "owner");
  const body = await bodyOf(call.request);
  const name = teamNameOf(body["name"]);
  const slug = teamSlugOf(body["slug"], name);
  const made = await TenantClient.createTeam(
    tenant,
    { tenantId: o.org.id },
    { slug, name },
  );
  return Response.json({ slug: made.slug, name: made.name }, { status: 201 });
}

/** @route PUT /api/orgs/:org/teams/:slug/members/:login */
async function putTeamMember(
  call: RestCall,
  org: string,
  slug: string,
  login: string,
): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const o = await orgAnd(call, org, [login]);
  const { standing, tenant } = await standingOf(
    call,
    caller,
    o.org.id,
    "owner",
  );
  requireStanding(standing, "owner");
  const teamId = await teamIdOf(tenant, o.org.id, slug);
  if (teamId === undefined) return fail(404, "no such team");
  const person = o.named.get(login.toLowerCase());
  if (person === undefined || person.type === "Organization")
    return fail(422, `${login} is not a member of ${o.org.login}`);
  // {role?: member|maintainer}: none adds a member, or leaves the role they have (a backup's restore
  // sends a maintainer's; an older backup sends none, and everyone is restored a member).
  const asked = (await bodyOf(call.request))["role"];
  if (asked !== undefined && asked !== "member" && asked !== "maintainer")
    return fail(400, "role must be member or maintainer");
  let role: "member" | "maintainer";
  try {
    role = await TenantClient.putTeamMember(
      tenant,
      { tenantId: o.org.id },
      teamId,
      person.id,
      asked,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 422)
      return fail(422, `${person.login} is not a member of ${o.org.login}`);
    throw error;
  }
  return Response.json({ slug, login: person.login, role });
}

/**
 * @route PUT /api/admin/orgs/:org/members/:login
 * A member restored from a backup, with the role it had and no invitation (main's restore: true).
 * A site administrator's only (siteAdmin: 401, 403); role member or owner (400); the org and a
 * person who isn't retired (404).
 */
async function putRestoredMember(
  call: AdminCall,
  org: string,
  login: string,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const body = await bodyOf(call.request);
  const role = body["role"];
  if (role !== "member" && role !== "owner")
    return fail(400, "role must be member or owner");
  const o = await orgAnd(
    { env: call.env, request: call.request, url: new URL(call.request.url) },
    org,
    [login],
  );
  const person = o.named.get(login.toLowerCase());
  if (person === undefined || person.type === "Organization" || person.retired)
    return fail(404, "no such user or agent");
  await TenantClient.restoreMember(
    await adminTenant(call, req, caller.principal.id),
    { tenantId: o.org.id },
    person.id,
    { role },
  );
  return Response.json({ login: person.login, role, restore: true });
}

export {
  ROUTE_CALLS,
  adminTenant,
  getAuditLog,
  getMembers,
  isSiteAdmin,
  getTeamMembers,
  getTeams,
  postTeam,
  putRestoredMember,
  putTeamMember,
  requireStanding,
  standingOf,
  teamIdOf,
};
