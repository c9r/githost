// GitHub's repository administration (/api/v3; docs/api/v3.md, "Repository administration"):
// changing and deleting a repository, its collaborators and their permission, its teams, and
// its events. The router has run authorize() and can(action) before each handler; changes go
// through the Repo DO with the caller as the actor, so its events (`member`, `repository`) feed
// the index and webhooks. Subrequests per handler: at most 4 beyond authorize(), named on each.
import { deleteRepo } from "../accounts/create";
import { ACCEPTANCE_ORG, validAccountLogin } from "../accounts/names";
import { rank, type Role } from "../auth/actions";
import { parsePaths } from "../auth/paths";
import {
  chainCap,
  inRepository,
  ownRole,
  type RepoPolicy,
  roleOf,
  type Subject,
} from "../auth/can";
import { repoStub, tenantStub, accountStub, accountStubByLogin } from "../env";
import { ownValue } from "../own";
import { feedRow, NOT_IN_FEED, type OutEvent } from "../events/feed";
import { actorId, REPO_EVENTS_MAX } from "../events/emit";
import { normalizePattern, validPattern } from "../patterns";
import type { AccountRef } from "../directory/directory";
import type { Actor } from "../repo";
import { permissionsOf } from "./permissions";
import { iso, repoShape, simpleUser } from "./shapes";
import { teamId } from "./v3-accounts";
import { invitationShape, inviteOrAdd } from "./v3-invitations";
import {
  conditional,
  ghBody,
  ghFail,
  ghJson,
  keyPage,
  keyPageResponse,
  keyPaging,
  noContent,
  pageResponse,
  paging,
  routeRepo,
  type Route,
  type V3Ctx,
} from "./v3";
import { param } from "./param";
import { accountsForWrite } from "../directory/accounts-d1";
import { lookupAccounts, lookupAccountsWithChain } from "../registry-client";
import { hideRemoved, tenantOfRepo } from "../events/tenant-reads";
import { ACCEPTANCE_TENANT, bySourceRole, type PeopleSource } from "../tenant";

const R = "/repos/:owner/:repo";

/** GitHub's permission names ↔ our roles (ours accepted too). */
const FROM_GITHUB: Record<string, Role> = {
  pull: "read",
  read: "read",
  triage: "triage",
  push: "write",
  write: "write",
  maintain: "maintain",
  admin: "admin",
};
/** GitHub's one-word permission for a role: `admin`, `maintain`, `push`, `triage`, `pull`. */
const TO_GITHUB: Record<Role, string> = {
  admin: "admin",
  maintain: "maintain",
  write: "push",
  triage: "triage",
  read: "pull",
};
/** `permission` in …/collaborators/:u/permission: GitHub's four legacy names. */
const legacyPermission = (r: Role | null) =>
  r === null
    ? "none"
    : r === "admin"
      ? "admin"
      : rank(r) >= rank("write")
        ? "write"
        : "read";

/** The Repo DO's actor for changes: the repository's handle and the caller. */
const actor = (c: V3Ctx): Actor => ({
  repo: routeRepo(c).handle,
  name: c.actor.name,
  kind: c.actor.kind,
  ...(c.actor.id !== undefined ? { id: c.actor.id } : {}),
});

/** A page's last login, where more follow it: per_page ≥ 1, so such a page is never empty. */
const lastLogin = (page: string[]): string => {
  const last = page.at(-1);
  if (last === undefined) throw new Error("a page with more after it is empty");
  return last;
};

const username = (c: V3Ctx): string => param(c, "username");

const userOf = (
  c: V3Ctx,
  a: Pick<AccountRef, "id" | "login" | "type" | "owner" | "ownerType">,
) =>
  simpleUser(c.origin, {
    id: a.id,
    login: a.login,
    type:
      a.type === "Bot"
        ? "Bot"
        : a.type === "Organization"
          ? "Organization"
          : "User",
    owner: a.owner,
    ...(a.ownerType !== undefined ? { ownerType: a.ownerType } : {}),
  });

const gitUrl = (c: V3Ctx) => {
  const r = routeRepo(c);
  return `${c.origin}${r.handle === r.name ? `/${r.name}` : `/${r.owner}/${r.name}`}.git`;
};

// ---- the repository ----

/**
 * The repository as GitHub answers it, for the caller: the Repo DO's access table and summary, in
 * parallel (2 calls). The owner's id is kept there; a repository from before it was kept gets it
 * from the directory once, and keeps it (2 more calls, that one time).
 */
export async function repoNow(c: V3Ctx) {
  const [info, sum] = await Promise.all([
    c.repo.accessInfo(),
    c.repo.summary(),
  ]);
  if (info === null) return ghFail(404, "Not Found");
  let ownerId = info.ownerId ?? null;
  if (ownerId === null) {
    const [o] = await lookupAccounts(c.env, [info.owner]);
    if (o !== undefined) {
      ownerId = o.id;
      await c.repo.setOwnerId(o.id);
    }
  }
  const d = c.can("metadata:read");
  return repoShape(c.origin, {
    id: info.id,
    owner: {
      id: ownerId ?? undefined,
      login: info.owner,
      type: info.ownerType,
    },
    name: info.name,
    visibility: info.visibility,
    description: sum.description ?? null,
    defaultBranch: sum.head,
    createdAt: info.createdAt,
    updatedAt: sum.updatedAt ?? info.createdAt,
    pushedAt: sum.lastPush?.at ?? null,
    role: d.ok ? d.role : null,
    protected: info.protected,
    cloneUrl: gitUrl(c),
  });
}

/** A repository description from a request body: a string up to 350 characters; null or "" clears it. */
export function descriptionOf(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return typeof v === "string" && v.length <= 350
    ? v
    : ghFail(422, "description must be a string of at most 350 characters", {
        errors: [
          { resource: "Repository", field: "description", code: "invalid" },
        ],
      });
}

/**
 * `PATCH /repos/:owner/:repo` `{private?, visibility?, description?, default_branch?}` (admins;
 * members:admin). `default_branch` must name an existing branch. `name` other than the current
 * one is 422 for now (renames are being designed). 4–6 calls.
 */
async function patchRepo(c: V3Ctx): Promise<Response> {
  const b = await ghBody(c.req);
  const known = [
    "private",
    "visibility",
    "name",
    "description",
    "default_branch",
  ];
  const unknown = Object.keys(b).filter((k) => !known.includes(k));
  if (unknown.length > 0)
    ghFail(422, `unsupported fields: ${unknown.join(", ")}`, {
      errors: unknown.map((field) => ({
        resource: "Repository",
        field,
        code: "unsupported",
      })),
    });
  if (b.name !== undefined && b.name !== routeRepo(c).name)
    ghFail(422, "rename not supported yet", {
      errors: [{ resource: "Repository", field: "name", code: "unsupported" }],
    });
  let vis: "private" | "public" | null = null;
  if (b.visibility !== undefined)
    vis =
      b.visibility === "public" || b.visibility === "private"
        ? b.visibility
        : ghFail(422, "visibility must be public or private");
  if (b.private !== undefined)
    vis =
      b.private === true
        ? "private"
        : b.private === false
          ? "public"
          : ghFail(422, "private must be a boolean");
  if (vis === "public" && routeRepo(c).owner.toLowerCase() === ACCEPTANCE_ORG)
    ghFail(422, "acceptance repositories are always private");
  // A fork of a private repository stays private, as on GitHub: making it public would publish
  // the parent's history to everyone (hardening.md M1). Its parent is asked as it is now (1 call).
  if (vis === "public" && vis !== c.policy!.visibility) {
    const f = await c.repo.forkInfo();
    if (f.parent !== null) {
      const parent = await repoStub(c.env, f.parent).policy(null);
      const same =
        parent !== null && (f.parentId === null || parent.id === f.parentId);
      if (!same || parent.visibility !== "public")
        ghFail(422, "a fork of a private repository can't be made public", {
          errors: [
            { resource: "Repository", field: "visibility", code: "invalid" },
          ],
        });
    }
  }
  const description = descriptionOf(b.description);
  const db = b.default_branch;
  const branch =
    db === undefined
      ? undefined
      : typeof db === "string" && db !== "" && !db.startsWith("refs/")
        ? db
        : ghFail(422, "default_branch must be a branch name", {
            errors: [
              {
                resource: "Repository",
                field: "default_branch",
                code: "invalid",
              },
            ],
          });
  if (description !== undefined || branch !== undefined) {
    const r = await c.repo.editRepo(
      {
        ...(description !== undefined ? { description } : {}),
        ...(branch !== undefined ? { defaultBranch: branch } : {}),
      },
      actor(c),
    );
    if (r === "no branch")
      ghFail(422, `${branch as string} is not a branch of this repository`, {
        errors: [
          { resource: "Repository", field: "default_branch", code: "invalid" },
        ],
      });
  }
  if (vis !== null && vis !== c.policy!.visibility)
    await c.repo.setVisibility(vis, actor(c));
  return ghJson(await repoNow(c));
}

/**
 * `DELETE /repos/:owner/:repo` (admins; members:admin). The acceptance repositories can't be
 * deleted. 503 with `Retry-After` while the repository's events are still being sent.
 */
async function removeRepo(c: V3Ctx): Promise<Response> {
  if (routeRepo(c).owner.toLowerCase() === ACCEPTANCE_ORG)
    ghFail(403, "acceptance repositories can't be deleted");
  const r = await deleteRepo(
    c.env,
    routeRepo(c),
    c.policy!.ownerType,
    actor(c),
  );
  if (r === "busy")
    return ghJson(
      {
        message:
          "The repository couldn't be deleted just now, and nothing was removed. Retry in a few seconds.",
        documentation_url: "https://docs.github.com/rest",
        status: "503",
      },
      503,
      { "retry-after": "5" },
    );
  return r === "ok" ? noContent() : ghFail(404, "Not Found");
}

// ---- collaborators ----

/**
 * `GET /repos/:owner/:repo/collaborators?affiliation=all|direct|outside`, by login, each with
 * `permissions`, `role_name`, a Bot's `agent_owner`, and ours: `sources` (where the role comes
 * from: owner, org, team, direct, admin) and `ref_patterns` (a direct grant's).
 * - `direct` (the settings page's): the Repo DO's grants, exactly as they stand, ≤ 500; role_name is the grant's.
 * - `all` (the default): everyone who holds a role, from every source (site administrators aren't
 *   listed for their instance-wide reach); role_name is the highest.
 *   Direct grants from the Repo DO, the rest from the repository's tenant, which has a change
 *   seconds after it's made.
 * - `outside`: direct grants to people who aren't members of the owning org, from the tenant.
 Signed-in readers may list them (GitHub asks for push: who works here, and for whom, is part of
 * the record), trimmed to direct grants unless they're the org's members or writers (below). Pages follow `after` (the last login) in the Link's next; `page`
 * alone reaches the first 400. Fixed calls: authorize, the Repo DO and the tenant in parallel (a
 * Bot owner's tenant needs the directory first), and the directory for the page's accounts.
 */
/**
 * The roles here of the page's agents' ancestors (V2): from this answer where it's complete for
 * them (`all`: after < login ≤ through), else one more tenant call for the rest (≤ ROLES_MAX, by key).
 * The owner of a person's repository administers it. Not known (the tenant hasn't the repository
 * yet): left out, and no limit is claimed from it.
 */
async function chainLimits(
  c: V3Ctx,
  tenant: () => Promise<number | undefined>,
  accounts: { type: string; chain: { login: string }[] }[],
  merged: Map<string, { role: Role }>,
  all: { after: string; through: string | null } | null,
): Promise<Map<string, Role | null>> {
  const out = new Map<string, Role | null>();
  const ask: string[] = [];
  for (const a of accounts)
    for (const l of a.type === "Bot"
      ? a.chain.map((x) => x.login.toLowerCase())
      : []) {
      if (out.has(l) || ask.includes(l)) continue;
      const m = merged.get(l);
      if (m !== undefined) out.set(l, m.role);
      else if (
        c.policy!.ownerType !== "Organization" &&
        l === c.policy!.owner.toLowerCase()
      )
        out.set(l, "admin");
      else if (
        all !== null &&
        l > all.after &&
        (all.through === null || l <= all.through)
      )
        out.set(l, null);
      else ask.push(l);
    }
  if (ask.length > 0) {
    const t = await tenant();
    const got: Record<string, string | null> | null =
      t === undefined
        ? null
        : await tenantStub(c.env, t).roles(c.policy!.id, ask);
    if (got !== null)
      for (const l of ask)
        out.set(l, (got[l] as Role | null | undefined) ?? null);
  }
  return out;
}

/** The lowest role along `chain` when it's below `own`: {login, role_name} (role_name null: no access here). */
function limitOf(
  links: { login: string }[],
  own: Role,
  roles: Map<string, Role | null>,
): { login: string; role_name: Role | null } | null {
  let cap: { login: string; role_name: Role | null } | null = null;
  for (const l of links.map((x) => x.login)) {
    if (!roles.has(l.toLowerCase())) continue;
    const r = roles.get(l.toLowerCase()) ?? null;
    if (rank(r) < rank(cap === null ? own : cap.role_name))
      cap = { login: l, role_name: r };
  }
  return cap;
}

async function listCollaborators(c: V3Ctx): Promise<Response> {
  const raw = c.url.searchParams.get("affiliation") ?? "all";
  const aff =
    raw === "all" || raw === "direct" || raw === "outside"
      ? raw
      : ghFail(422, "affiliation must be outside, direct or all");
  // Org membership is the org's to show (GET /orgs/:org/members): who holds a role through the org
  // or a team is listed to the org's members, the repository's writers and site administrators;
  // anyone else who reads it sees direct grants and owners. No extra call: the
  // caller's standing came with authorize().
  if (c.subject.type === "Anonymous") ghFail(401, "Requires authentication");
  const pol = c.policy!;
  // Reading only because it's public, you see the owner, not who else has access (githost-product,
  // 2026-12-12); GitHub's answer without push access.
  if (!inRepository(c.subject, pol))
    ghFail(403, "Must have push access to view repository collaborators.");
  const inOrg = Object.keys(c.subject.orgs).some(
    (o) => o.toLowerCase() === pol.owner.toLowerCase(),
  );
  const trimmed =
    pol.ownerType === "Organization" &&
    !c.subject.siteAdmin &&
    !inOrg &&
    !c.can("contents:write").ok;
  if (trimmed && aff === "outside")
    ghFail(
      403,
      "only the organization's members and the repository's writers can list its outside collaborators",
    );
  const pg = paging(c.url);
  const after = (c.url.searchParams.get("after") ?? "").toLowerCase();
  const skip = after === "" ? (pg.page - 1) * pg.perPage : 0;
  // Direct grants are read from the Repo DO alone, by login: `page` reaches further there.
  if (skip + pg.perPage > (aff === "direct" ? 5000 : 400))
    ghFail(422, "follow the Link header's next to page further");
  const n = skip + pg.perPage;
  // The owner's tenant: its id, as events() takes it; the built-in org's, and a Bot owner's (its person's) by name.
  // The owner's id is its tenant unless it's none (not kept) or the owner is a Bot.
  const ownerTenant = pol.ownerId ?? null;
  const botOwned = pol.botOwner !== undefined;
  let tid: Promise<number | undefined> | undefined;
  const tenant = () =>
    (tid ??=
      routeRepo(c).owner.toLowerCase() === ACCEPTANCE_ORG
        ? Promise.resolve(ACCEPTANCE_TENANT)
        : ownerTenant !== null && !botOwned
          ? Promise.resolve(ownerTenant)
          : tenantOfRepo(c.env, routeRepo(c).handle));
  // The direct grants past the cursor, one more than the page reaches: the page's share of them,
  // and whether there are more, read by login from the Repo DO (never a capped whole list).
  // With affiliation=direct the same call counts them (x-total-count: "N with direct access").
  let directTotal: number | undefined;
  const [direct, got] = await Promise.all([
    aff === "outside"
      ? null
      : aff === "direct"
        ? c.repo.collaboratorPageCounted(after, n + 1).then((r) => {
            directTotal = r.total;
            return r.rows;
          })
        : c.repo.collaboratorPage(after, n + 1),
    // Trimmed, only direct grants show (the owner is an org, never listed): the Repo DO has them all,
    // so pages are full and there's one call fewer.
    aff === "direct" || trimmed
      ? null
      : tenant().then((t) =>
          t === undefined
            ? null
            : tenantStub(c.env, t).people(
                pol.id,
                aff === "all" ? "others" : "outside",
                after,
                n,
              ),
        ),
  ]);
  const merged = new Map<
    string,
    {
      role: Role;
      sources: PeopleSource[];
      refs: string[] | null;
      paths: string[] | null;
    }
  >();
  // Paths are kept by the repository alone: a direct grant's, below.
  for (const x of got?.rows ?? [])
    merged.set(x.login, {
      role: x.role,
      sources: x.sources,
      refs: x.refs,
      paths: null,
    });
  // The tenant's answer is complete through `through`; direct grants past it wait for the next page.
  const through = got === null ? null : got.through;
  for (const d of direct ?? []) {
    const l = d.login.toLowerCase();
    if (l <= after || (through !== null && l > through)) continue;
    const m = merged.get(l);
    if (m !== undefined) {
      m.sources = bySourceRole([
        { kind: "direct", role_name: d.role },
        ...m.sources,
      ]);
      if (rank(d.role) > rank(m.role)) m.role = d.role;
      m.refs = d.refs;
      m.paths = d.paths;
    } else
      merged.set(l, {
        role: d.role,
        sources: [{ kind: "direct", role_name: d.role }],
        refs: d.refs,
        paths: d.paths,
      });
  }
  if (trimmed)
    for (const [l, x] of merged) {
      const seen = x.sources.filter(
        (src) => src.kind === "direct" || src.kind === "owner",
      );
      const [top] = seen;
      if (top === undefined) merged.delete(l);
      // The role these sources give (they're highest first), so a hidden team's grant doesn't show through.
      else Object.assign(x, { sources: seen, role: top.role_name });
    }
  const logins = [...merged.keys()].sort();
  const page = logins.slice(skip, n);
  const nextAfter =
    logins.length > n ? lastLogin(page) : aff !== "direct" ? through : null;
  const accounts = new Map(
    (page.length > 0 ? await lookupAccountsWithChain(c.env, page) : []).map(
      (a) => [a.login.toLowerCase(), a],
    ),
  );
  // Trimmed, roles through the org and its teams are hidden: an ancestor's too, so no limits show.
  const limits = trimmed
    ? null
    : await chainLimits(
        c,
        tenant,
        [...accounts.values()],
        merged,
        aff === "all" && got !== null ? { after, through } : null,
      );
  // An account deleted since its grant can't act here: it isn't listed.
  const items = page.flatMap((l) => {
    const a = accounts.get(l);
    const x = merged.get(l)!;
    if (a === undefined || a.type === "Organization") return [];
    // V2: an agent acts here with at most its chain's lowest role (auth/can.ts chainCap): which, when it's lower.
    const lim =
      a.type === "Bot" && limits !== null
        ? limitOf(a.chain, x.role, limits)
        : null;
    return [
      {
        ...userOf(c, a),
        permissions: permissionsOf(x.role),
        role_name: x.role,
        ref_patterns: x.refs,
        paths: x.paths,
        sources: x.sources,
        ...(a.type === "Bot" ? { limited_by: lim } : {}),
      },
    ];
  });
  const res = pageResponse(
    c,
    pg,
    items,
    nextAfter !== null,
    after === "" ? directTotal : undefined,
  );
  // Ours: whether this list leaves out roles through the org and its teams (the page says so).
  res.headers.set("x-githost-members", trimmed ? "trimmed" : "all");
  const link = res.headers.get("link");
  if (nextAfter !== null && link !== null)
    res.headers.set(
      "link",
      link.replace(/<([^>]*)>; rel="next"/, (_m, u: string) => {
        const next = new URL(u);
        next.searchParams.set("after", nextAfter);
        next.searchParams.delete("page");
        return `<${next.href}>; rel="next"`;
      }),
    );
  return res;
}

/**
 * A login's role on this repository from every source (roleOf()): its account, then the Repo DO's
 * policy for it with its standing with the owner (access(), fresh: the owner asked now, as a
 * request's re-ask is; the policy's teams are its own teams' grants). 2 calls, then up to 1 more
 * from the Repo DO to the owner.
 */
async function roleOfLogin(
  c: V3Ctx,
  login: string,
): Promise<{
  account: AccountRef | null;
  role: Role | null;
  limitedBy?: { login: string; role_name: Role | null } | null;
}> {
  if (!validAccountLogin(login)) return { account: null, role: null };
  const owner = c.policy!.owner;
  // The account first: an agent's chain (V2, the directory's creator_id walk) goes with the two calls after it.
  const [a] = await lookupAccountsWithChain(c.env, [login]);
  if (a === undefined || a.type === "Organization")
    return { account: a ?? null, role: null };
  const chain = a.type === "Bot" ? a.chain : [];
  const links = chain.map((l) => l.login);
  const { part, owner: view } = await c.repo.access(login, true, {}, links);
  if (part === null) return { account: a, role: null };
  const membership = view?.membership ?? null;
  const subject: Subject = {
    id: a.id,
    login: a.login,
    type: a.type === "Bot" ? "Bot" : "User",
    siteAdmin: false,
    owner: a.owner,
    orgs: membership === null ? {} : { [owner]: membership },
    token: null,
    chain,
  };
  const policy: RepoPolicy = {
    ...part,
    baseRole:
      part.ownerType === "Organization" ? (view?.baseRole ?? null) : null,
    botOwner: view?.botOwner ?? undefined,
    ...(chain.length > 0 ? { chainOrgs: view?.chain ?? {} } : {}),
  };
  // The role can() acts on: capped by the chain, and by whom (null: nothing taken away).
  const cap = chainCap(subject, policy, ownRole(subject, policy));
  return {
    account: a,
    role: roleOf(subject, policy),
    ...(a.type === "Bot"
      ? {
          limitedBy:
            cap === null ? null : { login: cap.login, role_name: cap.role },
        }
      : {}),
  };
}

/** `GET /repos/:owner/:repo/collaborators/:username`: 204 if they can read it, else 404. 3 calls. */
async function isCollaborator(c: V3Ctx): Promise<Response> {
  return (await roleOfLogin(c, username(c))).role !== null
    ? noContent()
    : ghFail(404, "Not Found");
}

/** `GET /repos/:owner/:repo/collaborators/:username/permission`: their role from every source. 3 calls. */
async function collaboratorPermission(c: V3Ctx): Promise<Response> {
  const r = await roleOfLogin(c, username(c));
  const a = r.account ?? ghFail(404, "Not Found");
  return ghJson({
    permission: legacyPermission(r.role),
    role_name: r.role ?? "none",
    user: {
      ...userOf(c, a),
      permissions: permissionsOf(r.role),
      role_name: r.role ?? "none",
    },
    ...(r.limitedBy !== undefined ? { limited_by: r.limitedBy } : {}),
  });
}

/**
 * `PUT /repos/:owner/:repo/collaborators/:username` `{permission?, ref_patterns?}` (admins).
 * GitHub's answer: 201 with the invitation they must accept (threat review H6), or 204 when added
 * or changed at once (api/v3-invitations.ts says who is). Ours: `ref_patterns`, the refs their
 * writes are limited to. At most 5 calls.
 */
async function putCollaborator(c: V3Ctx): Promise<Response> {
  const b = await ghBody(c.req);
  const perm = b.permission ?? "push";
  const role =
    (typeof perm === "string" ? ownValue(FROM_GITHUB, perm) : undefined) ??
    ghFail(422, "permission must be pull, triage, push, maintain or admin");
  const pats = b.ref_patterns;
  const refs =
    pats === undefined || pats === null
      ? null
      : Array.isArray(pats) && pats.length > 0 && pats.every(validPattern)
        ? pats.map(normalizePattern)
        : ghFail(
            422,
            "ref_patterns must be a non-empty list of ref patterns, or null",
          );
  const name = username(c);
  if (!validAccountLogin(name)) ghFail(404, "Not Found");
  const [a] = await accountsForWrite(c.env, [name]);
  if (a === undefined || a.type === "Organization")
    return ghFail(404, "Not Found");
  const paths =
    b.paths === undefined || b.paths === null
      ? null
      : parsePaths(b.paths, "paths");
  if (typeof paths === "string") return ghFail(422, paths);
  const out = await inviteOrAdd(c, a, { role, refs, paths }, actor(c));
  if ("added" in out) return noContent();
  return ghJson(
    invitationShape(
      c.origin,
      {
        id: c.policy!.id,
        full: routeRepo(c).full,
        owner: routeRepo(c).owner,
        name: routeRepo(c).name,
      },
      out.invitation,
      a,
    ),
    201,
  );
}

/**
 * `DELETE /repos/:owner/:repo/collaborators/:username` (admins): 204 whether or not they were one.
 * 1 call; when one was removed, the index forgets their access in the same request (hideRemoved, 3 more).
 */
async function deleteCollaborator(c: V3Ctx): Promise<Response> {
  const name = username(c);
  const removed = validAccountLogin(name)
    ? await c.repo.removeCollaborator(name, actor(c))
    : null;
  if (removed !== null)
    await hideRemoved(
      c.env,
      name,
      routeRepo(c).owner,
      c.policy!.id,
      removed.seq,
    );
  return noContent();
}

// ---- teams ----

/**
 * `GET /repos/:owner/:repo/teams`: the teams granted it (org repositories), by slug: a page of the
 * Repo DO's grants (keyPaging) and the org's teams of those slugs. A grant whose team is gone (or
 * made again under its slug, a new team) grants nothing and isn't listed, so a page may hold fewer
 * than `per_page` and still link a next one. 3 calls.
 */
async function listRepoTeams(c: V3Ctx): Promise<Response> {
  const p = keyPaging(c.url);
  if (c.policy!.ownerType !== "Organization")
    return keyPageResponse(c, p, [], null);
  const [rows, org] = await Promise.all([
    c.repo.teamGrantPage(p.after, p.perPage + 1, p.offset),
    accountStubByLogin(c.env, c.policy!.owner).profile(),
  ]);
  if (org === null) return ghFail(404, "Not Found");
  const { page, next } = keyPage(rows, p, (g) => g.slug);
  const bySlug = new Map(
    (page.length > 0
      ? await accountStub(c.env, org).teamsNamed(page.map((g) => g.slug))
      : []
    ).map((t) => [t.slug, t]),
  );
  return keyPageResponse(
    c,
    p,
    page.flatMap((g) => {
      const t = bySlug.get(g.slug);
      if (t === undefined || t.id !== g.teamId) return [];
      const api = `${c.origin}/api/v3/orgs/${encodeURIComponent(org.login)}/teams/${encodeURIComponent(t.slug)}`;
      return [
        {
          id: teamId(org.id, t.id),
          url: api,
          html_url: `${c.origin}/orgs/${encodeURIComponent(org.login)}/teams/${encodeURIComponent(t.slug)}`,
          name: t.name,
          slug: t.slug,
          description: null,
          privacy: "closed",
          notification_setting: "notifications_enabled",
          permission: TO_GITHUB[g.role],
          permissions: permissionsOf(g.role),
          role_name: g.role,
          members_url: `${api}/members{/member}`,
          repositories_url: `${api}/repos`,
          parent: null,
        },
      ];
    }),
    next,
  );
}

// ---- events ----

const ZERO = "0".repeat(40);
const pascal = (s: string) =>
  s.replace(/(^|[_.])(\w)/g, (_m, _s, ch: string) => ch.toUpperCase());

/** GitHub's event for one of the index's feed rows; our `githost` field keeps the row. */
function eventShape(c: V3Ctx, e: OutEvent, actors: Map<string, AccountRef>) {
  const {
    id,
    cursor: _c,
    at,
    repo: _r,
    agent,
    agent_id: _a,
    kind: _k,
    type: t,
    notify: _n,
    ...data
  } = e;
  const short = (ref: string) => ref.replace(/^refs\/(heads|tags)\//, "");
  let type: string;
  let payload: Record<string, unknown> = data;
  if (t === "ref.updated") {
    const ref = typeof data.ref === "string" ? data.ref : "";
    const refType = ref.startsWith("refs/tags/") ? "tag" : "branch";
    if (data.new === ZERO) {
      type = "DeleteEvent";
      payload = {
        ref: short(ref),
        ref_type: refType,
        pusher_type: "user",
      };
    } else if (data.old === ZERO) {
      type = "CreateEvent";
      payload = {
        ref: short(ref),
        ref_type: refType,
        master_branch: null,
        description: null,
        pusher_type: "user",
      };
    } else {
      type = "PushEvent";
      payload = {
        repository_id: c.policy!.id,
        push_id: id,
        ref,
        head: data.new,
        before: data.old,
      };
    }
  } else type = `${pascal(t)}Event`;
  // repoEvents' rows: null when the event kept no actor id.
  const agentId = e.agent_id ?? null;
  const a =
    agentId === null
      ? actors.get(agent.toLowerCase())
      : {
          id: agentId,
          login: agent,
          type: e.kind === "agent" ? "Bot" : "User",
        };
  const u = simpleUser(c.origin, {
    id: a?.id,
    login: a?.login ?? agent,
    type: a?.type === "Bot" ? "Bot" : "User",
  });
  return {
    id: String(id),
    type,
    actor: {
      id: u.id,
      login: u.login,
      display_login: u.login,
      gravatar_id: "",
      url: u.url,
      avatar_url: u.avatar_url,
    },
    repo: {
      id: c.policy!.id,
      name: routeRepo(c).full,
      url: `${c.origin}/api/v3/repos/${routeRepo(c).full}`,
    },
    payload,
    public: c.policy!.visibility === "public",
    created_at: iso(at),
    // Ours: the feed row as /api/events has it.
    githost: { type: t, ...data },
  };
}

/**
 * `GET /repos/:owner/:repo/events`: newest first, payloads whole, as GitHub: the newest
 * REPO_EVENTS_MAX, none older than 90 days (metadata:read). They're the repository's own
 * (the Repo DO's events, events/emit.ts recentEvents); the global feed keeps only a slim row.
 * Repo DO 1 (+ D1 1 for rows without an actor id).
 */
async function repoEvents(c: V3Ctx): Promise<Response> {
  const p = paging(c.url);
  const from = (p.page - 1) * p.perPage;
  if (from >= REPO_EVENTS_MAX) return pageResponse(c, p, [], false);
  const { top, events } = await c.repo.recentEvents(from, p.perPage + 1, [
    ...NOT_IN_FEED,
  ]);
  // The newest event fixes every page: a client that has it gets 304.
  const cond = await conditional(
    c,
    top === undefined ? "none" : String(top.seq),
    top === undefined ? null : top.at,
  );
  if (cond.notModified !== null) return cond.notModified;
  // As the feed shows them (feedRow: `push` is ref.updated; access changes aren't listed;
  // recentEvents leaves old review.* rows out), whole.
  const rows: OutEvent[] = [];
  for (const ev of events.slice(0, p.perPage)) {
    const row = feedRow(ev);
    if (row === null) continue;
    rows.push({
      ...row.data,
      id: ev.seq,
      cursor: String(ev.seq),
      at: Date.parse(ev.at),
      repo: routeRepo(c).handle,
      agent: ev.actor.login,
      agent_id: actorId(ev.actor),
      kind: ev.actor.kind ?? (ev.actor.type === "Bot" ? "agent" : "user"),
      type: row.type,
    });
  }
  const logins = [
    ...new Set(
      rows
        .filter((e) => (e.agent_id ?? null) === null)
        .map((e) => e.agent.toLowerCase()),
    ),
  ];
  const actors = new Map(
    (logins.length > 0 ? await lookupAccounts(c.env, logins) : []).map((a) => [
      a.login.toLowerCase(),
      a,
    ]),
  );
  const more = events.length > p.perPage && from + p.perPage < REPO_EVENTS_MAX;
  const out = pageResponse(
    c,
    p,
    rows.map((e) => eventShape(c, e, actors)),
    more,
  );
  for (const [k, v] of Object.entries(cond.headers)) out.headers.set(k, v);
  return out;
}

export const routes: Route[] = [
  { method: "PATCH", pattern: R, action: "members:admin", handler: patchRepo },
  {
    method: "DELETE",
    pattern: R,
    action: "members:admin",
    handler: removeRepo,
  },
  {
    method: "GET",
    pattern: `${R}/collaborators`,
    action: "metadata:read",
    handler: listCollaborators,
  },
  {
    method: "GET",
    pattern: `${R}/collaborators/:username`,
    action: "metadata:read",
    handler: isCollaborator,
  },
  {
    method: "PUT",
    pattern: `${R}/collaborators/:username`,
    action: "members:admin",
    handler: putCollaborator,
  },
  {
    method: "DELETE",
    pattern: `${R}/collaborators/:username`,
    action: "members:admin",
    handler: deleteCollaborator,
  },
  {
    method: "GET",
    pattern: `${R}/collaborators/:username/permission`,
    action: "metadata:read",
    handler: collaboratorPermission,
  },
  {
    method: "GET",
    pattern: `${R}/teams`,
    action: "metadata:read",
    handler: listRepoTeams,
  },
  {
    method: "GET",
    pattern: `${R}/events`,
    action: "metadata:read",
    handler: repoEvents,
  },
];
