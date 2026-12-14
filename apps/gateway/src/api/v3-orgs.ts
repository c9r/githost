// GitHub's organizations, write side, and the reads that go with them (/api/v3; docs/API.md,
// "Organizations: members and teams"): the org's settings, memberships, teams and their members,
// a team's repository grants, and creating repositories. Every change goes through
// plat-accounts' helpers (accounts/orgs.ts setMembership, accounts/grants.ts setTeamGrant, the
// org's Account DO team methods) with the caller as the event actor, so the index and the org's
// events stay right. Subrequests per handler: at most 6, named on each.
import type { AccountInfo } from "../accounts/account";
import { createRepo, type NewGrant } from "../accounts/create";
import { setTeamGrant } from "../accounts/grants";
import { ghRefusal } from "../plans/plans-refusal";
import {
  ACCEPTANCE_ORG,
  parseRepo,
  type RepoRef,
  scopedParts,
  slugify,
  validAccountLogin,
  validRepoName,
  validTeamSlug,
} from "../accounts/names";
import { setMembership } from "../accounts/orgs";
import type { Role } from "../auth/actions";
import { tokenScope } from "../auth/can";
import { accountStub, repoStub } from "../env";
import { actorOf, type EventActor } from "../events/emit";
import type { AccountRef } from "../registry";
import { orgShape, orgView, teamShape } from "./v3-accounts";
import { inviteMemberOrAdd } from "./v3-invitations";
import { repoShape, simpleUser, textOrNull } from "./shapes";
import { descriptionOf } from "./v3-repos";
import {
  ghBody,
  ghFail,
  ghJson,
  keyPage,
  keyPageResponse,
  keyPaging,
  noContent,
  pageResponse,
  paging,
  type Route,
  type V3Ctx,
} from "./v3";
import { param } from "./param";
import { accountsForWrite, lookupAccounts } from "../registry-client";
import { tenantStub } from "../env";
import { ownValue } from "../own";

/** The caller as the events name them. */
const by = (c: V3Ctx): EventActor =>
  actorOf(c.actor.name, c.actor.kind, c.subject.id);

type View = Awaited<ReturnType<typeof orgView>>;

/** Members only: everyone else gets 404, as if the org's insides didn't exist. */
const needMember = (v: View) => {
  if (!v.member) ghFail(404, "Not Found");
};
/** Owners only: members get 403 with why, everyone else 404. */
const needOwner = (v: View) => {
  if (v.role !== "owner") {
    if (v.member)
      ghFail(403, "You must be an organization owner", {
        hint: "ask an owner of the organization",
      });
    else ghFail(404, "Not Found");
  }
};

/** GitHub's permission names ↔ our roles (`pull` … `admin`; ours accepted too). */
const FROM_GITHUB: Record<string, Role> = {
  pull: "read",
  read: "read",
  triage: "triage",
  push: "write",
  write: "write",
  maintain: "maintain",
  admin: "admin",
};
const BASE = ["none", "read", "write", "admin"] as const;

const login = (c: V3Ctx) => {
  const v = param(c, "username");
  return validAccountLogin(v) || v.toLowerCase() === ACCEPTANCE_ORG
    ? v
    : ghFail(404, "Not Found");
};

/** A user or agent by login (not an org), or 404. 1 call: D1, or the Registry DO for a write's check. */
async function person(
  c: V3Ctx,
  name: string,
  forWrite = false,
): Promise<AccountRef> {
  const [a] = forWrite
    ? await accountsForWrite(c.env, [name])
    : await lookupAccounts(c.env, [name]);
  return a !== undefined && a.type !== "Organization"
    ? a
    : ghFail(404, "Not Found");
}

const userOf = (c: V3Ctx, a: AccountRef) =>
  simpleUser(c.origin, {
    id: a.id,
    login: a.login,
    type: a.type === "Bot" ? "Bot" : "User",
    owner: a.owner,
    ...(a.ownerType !== undefined ? { ownerType: a.ownerType } : {}),
  });

// ---- the org ----

/** `PATCH /orgs/:org` `{default_repository_permission}` (owners). 3 calls. */
async function patchOrg(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needOwner(v);
  const b = await ghBody(c.req);
  const unknown = Object.keys(b).filter(
    (k) => k !== "default_repository_permission",
  );
  if (unknown.length > 0)
    ghFail(422, `unsupported fields: ${unknown.join(", ")}`, {
      errors: unknown.map((field) => ({
        resource: "Organization",
        field,
        code: "unsupported",
      })),
    });
  const r = b.default_repository_permission;
  if (r !== undefined) {
    if (!(BASE as readonly unknown[]).includes(r))
      ghFail(
        422,
        "default_repository_permission must be none, read, write or admin",
      );
    const role = r === "none" ? null : (r as Role);
    await accountStub(c.env, v.org.login).setBaseRole(role, by(c));
    v.org.baseRole = role;
  }
  return ghJson(orgShape(c.origin, v.org, v));
}

// ---- members ----

function membershipShape(
  c: V3Ctx,
  org: AccountInfo,
  a: AccountRef,
  role: "member" | "owner",
) {
  return {
    url: `${c.origin}/api/v3/orgs/${encodeURIComponent(org.login)}/memberships/${encodeURIComponent(a.login)}`,
    state: "active",
    role: role === "owner" ? "admin" : "member",
    organization_url: `${c.origin}/api/v3/orgs/${encodeURIComponent(org.login)}`,
    organization: simpleUser(c.origin, {
      id: org.id,
      login: org.login,
      type: "Organization",
    }),
    user: userOf(c, a),
  };
}

/** `GET /orgs/:org/members/:username`: 204 for a member, 404 otherwise (members ask). 3 calls. */
async function isMember(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needMember(v);
  const m = await accountStub(c.env, v.org.login).ownerView(login(c));
  return m !== null && m.membership !== null
    ? noContent()
    : ghFail(404, "Not Found");
}

/** `GET /orgs/:org/memberships/:username` (members). 4 calls. */
async function getMembership(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needMember(v);
  const name = login(c);
  const [m, a] = await Promise.all([
    accountStub(c.env, v.org.login).ownerView(name),
    person(c, name),
  ]);
  if (m === null || m.membership === null) return ghFail(404, "Not Found");
  return ghJson(membershipShape(c, v.org, a, m.membership.role));
}

/**
 * `PUT /orgs/:org/memberships/:username` `{role: "member"|"admin"}` (owners). GitHub's answer: the
 * membership, `state: "pending"` while they have an invitation to accept (threat review H6;
 * api/v3-invitations.ts says who joins at once). At most 9 calls.
 */
async function putMembership(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needOwner(v);
  const b = await ghBody(c.req);
  const role =
    b.role === undefined || b.role === "member"
      ? "member"
      : b.role === "admin"
        ? "owner"
        : ghFail(422, "role must be member or admin");
  const a = await person(c, login(c), true);
  const out = await inviteMemberOrAdd(
    c,
    { id: v.org.id, login: v.org.login },
    a,
    role,
    by(c),
  );
  return ghJson({
    ...membershipShape(c, v.org, a, role),
    state: "invitation" in out ? "pending" : "active",
  });
}

/** `DELETE /orgs/:org/members/:username`, `/memberships/:username` (owners; members for themselves). 4 calls. */
async function removeMember(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  const name = login(c);
  const self = v.member && c.subject.login.toLowerCase() === name.toLowerCase();
  if (!self) needOwner(v);
  return (await setMembership(c.env, v.org.login, name, null, by(c)))
    ? noContent()
    : ghFail(404, "Not Found");
}

// ---- teams ----

/** The team by slug, or 404. 1 call (an indexed read). */
async function findTeam(c: V3Ctx, v: View) {
  const slug = param(c, "team_slug");
  const [t] = validTeamSlug(slug)
    ? await accountStub(c.env, v.org.login).teamsNamed([slug])
    : [];
  return t ?? ghFail(404, "Not Found");
}

/** `POST /orgs/:org/teams` `{name, description?, privacy?, permission?}` (owners). 4 calls. */
async function createTeam(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needOwner(v);
  const b = await ghBody(c.req);
  const name =
    typeof b.name === "string" && b.name.trim() !== "" && b.name.length <= 100
      ? b.name.trim()
      : ghFail(422, "name is required", {
          errors: [{ resource: "Team", field: "name", code: "missing_field" }],
        });
  const slug = slugify(name);
  if (!validTeamSlug(slug)) ghFail(422, "name must contain a letter or digit");
  const org = accountStub(c.env, v.org.login);
  const made = await org.createTeam(slug, name, by(c));
  if (made !== "made")
    ghFail(
      422,
      made === "agent"
        ? `an agent of this organization is called ${slug}: teams and agents share one set of names`
        : `a team named ${slug} already exists`,
      {
        errors: [{ resource: "Team", field: "name", code: "already_exists" }],
      },
    );
  return ghJson(
    teamShape(
      c.origin,
      v.org,
      await findTeam({ ...c, params: { ...c.params, team_slug: slug } }, v),
    ),
    201,
  );
}

/** `GET /orgs/:org/teams/:team_slug` (members). 3 calls. */
async function getTeam(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needMember(v);
  return ghJson(teamShape(c.origin, v.org, await findTeam(c, v)));
}

/** `DELETE /orgs/:org/teams/:team_slug` (owners). 3 calls. */
async function deleteTeam(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needOwner(v);
  const slug = param(c, "team_slug");
  return validTeamSlug(slug) &&
    (await accountStub(c.env, v.org.login).deleteTeam(slug, by(c)))
    ? noContent()
    : ghFail(404, "Not Found");
}

/** `GET /orgs/:org/teams/:team_slug/members` (members), by login, a page read from the org (keyPaging). 4 calls. */
async function teamMembers(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needMember(v);
  const slug = param(c, "team_slug");
  const p = keyPaging(c.url);
  const rows =
    (validTeamSlug(slug)
      ? await accountStub(c.env, v.org.login).teamMembers(
          slug,
          p.after,
          p.perPage + 1,
          p.offset,
        )
      : null) ?? ghFail(404, "Not Found");
  const { page: slice, next } = keyPage(rows, p, (m) => m.login.toLowerCase());
  const ids = new Map(
    (slice.length > 0
      ? await lookupAccounts(
          c.env,
          slice.map((m) => m.login),
        )
      : []
    ).map((a) => [a.login.toLowerCase(), a]),
  );
  return keyPageResponse(
    c,
    p,
    slice.map((m) => {
      const a = ids.get(m.login.toLowerCase());
      return a === undefined
        ? simpleUser(c.origin, { login: m.login, type: "User" })
        : userOf(c, a);
    }),
    next,
  );
}

const teamMembership = (c: V3Ctx, org: string, slug: string, name: string) => ({
  url: `${c.origin}/api/v3/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/memberships/${encodeURIComponent(name)}`,
  role: "member",
  state: "active",
});

/** `GET /orgs/:org/teams/:team_slug/memberships/:username` (members). 4 calls. */
async function getTeamMembership(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needMember(v);
  const name = login(c);
  // ownerView lists a member's teams by id (can() matches grants by id, not slug).
  const [t, m] = await Promise.all([
    findTeam(c, v),
    accountStub(c.env, v.org.login).ownerView(name),
  ]);
  if (m?.membership?.teams.includes(String(t.id)) !== true)
    ghFail(404, "Not Found");
  return ghJson(teamMembership(c, v.org.login, param(c, "team_slug"), name));
}

/** `PUT /orgs/:org/teams/:team_slug/memberships/:username` (owners; org members only). 3 calls. */
async function putTeamMembership(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needOwner(v);
  const name = login(c);
  const slug = param(c, "team_slug");
  const r = validTeamSlug(slug)
    ? await accountStub(c.env, v.org.login).addTeamMember(slug, name, by(c))
    : "no team";
  if (r === "no team") ghFail(404, "Not Found");
  if (r === "not a member")
    ghFail(422, `${name} is not a member of ${v.org.login}`, {
      hint: `add them first: PUT /orgs/${v.org.login}/memberships/${name}`,
    });
  return ghJson(teamMembership(c, v.org.login, slug, name));
}

/** `DELETE /orgs/:org/teams/:team_slug/memberships/:username` (owners). 3 calls. */
async function deleteTeamMembership(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needOwner(v);
  const slug = param(c, "team_slug");
  const ok =
    validTeamSlug(slug) &&
    (await accountStub(c.env, v.org.login).removeTeamMember(
      slug,
      login(c),
      by(c),
    ));
  return ok ? noContent() : ghFail(404, "Not Found");
}

/**
 * `GET /orgs/:org/teams/:team_slug/repos` (members): the team's repositories, by name, each with
 * the team's role in `permissions` and `role_name`. The org's team_repos page, then the index's
 * facts for it (id, visibility, dates). 4 calls (5 on the built-in org's first use). Pages follow `after` (the last name) in the Link's next;
 * `page` alone reaches the first 400.
 */
async function teamRepos(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needMember(v);
  const pg = paging(c.url);
  const after = c.url.searchParams.get("after") ?? "";
  const skip = after === "" ? (pg.page - 1) * pg.perPage : 0;
  if (skip + pg.perPage + 1 > 500)
    ghFail(422, "follow the Link header's next to page further");
  const slug = param(c, "team_slug");
  const rows =
    (validTeamSlug(slug)
      ? await accountStub(c.env, v.org.login).teamRepos(
          slug,
          after,
          skip + pg.perPage + 1,
          // A fine-grained token limited to some repositories lists only those, like every list.
          tokenScope(c.subject.token),
        )
      : null) ?? ghFail(404, "Not Found");
  const page = rows.slice(skip, skip + pg.perPage).flatMap((r) => {
    const rn = parseRepo(r.repo);
    return rn === undefined ? [] : [{ rn, role: r.role }];
  });
  const more = rows.length > skip + pg.perPage;
  // The org's own tenant (its id) has its repositories' facts.
  const facts = new Map(
    (page.length > 0
      ? await tenantStub(c.env, v.org.id).reposByName(
          page.map((x) => x.rn.handle),
        )
      : []
    ).map((f) => [f.name.toLowerCase(), f]),
  );
  const items = page.map(({ rn, role }) => {
    const f = facts.get(rn.handle.toLowerCase());
    // The name as created (the grant keeps it as typed).
    const name =
      f === undefined ? rn.name : f.name.slice(f.name.lastIndexOf("/") + 1);
    return repoShape(c.origin, {
      ...(f?.id != null ? { id: f.id } : {}),
      owner: { id: v.org.id, login: v.org.login, type: v.org.type },
      name,
      visibility: f?.visibility === "public" ? "public" : "private",
      defaultBranch: f?.defaultBranch ?? null,
      createdAt: f?.createdAt ?? null,
      updatedAt: f?.updatedAt ?? f?.createdAt ?? null,
      pushedAt: f?.lastPushAt ?? null,
      role,
      cloneUrl: `${c.origin}${rn.handle === rn.name ? `/${name}` : `/${v.org.login}/${name}`}.git`,
    });
  });
  const res = pageResponse(c, pg, items, more);
  const link = res.headers.get("link");
  const last = rows[skip + pg.perPage - 1];
  if (more && link !== null && last !== undefined)
    res.headers.set(
      "link",
      link.replace(/<([^>]*)>; rel="next"/, (_m, u: string) => {
        const n = new URL(u);
        n.searchParams.set("after", last.repo.toLowerCase());
        return `<${n.href}>; rel="next"`;
      }),
    );
  return res;
}

/**
 * `PUT /orgs/:org/teams/:team_slug/repos/:owner/:repo` `{permission}` and `DELETE` (owners; the
 * org's own repositories). setTeamGrant: the org's DO, then the Repo DO. 4 calls.
 */
async function teamRepoGrant(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needOwner(v);
  const rn = parseRepo(`${param(c, "owner")}/${param(c, "repo")}`);
  const slug = param(c, "team_slug");
  if (
    rn === undefined ||
    rn.owner.toLowerCase() !== v.org.login.toLowerCase() ||
    !validTeamSlug(slug)
  )
    return ghFail(404, "Not Found");
  let role: Role | null = null;
  if (c.req.method === "PUT") {
    const b = await ghBody(c.req);
    const p = b.permission ?? "push";
    role =
      (typeof p === "string" ? ownValue(FROM_GITHUB, p) : undefined) ??
      ghFail(422, "permission must be pull, triage, push, maintain or admin");
  }
  const r = await setTeamGrant(c.env, rn, slug, role, {
    repo: rn.handle,
    name: c.actor.name,
    kind: c.actor.kind,
    ...(c.actor.id !== undefined ? { id: c.actor.id } : {}),
  });
  return r === "ok" ? noContent() : ghFail(404, "Not Found");
}

// ---- creating repositories ----

/** The body of `POST /user/repos` and `/orgs/:org/repos`: `{name, private?, visibility?, description?}`. */
async function createBody(
  c: V3Ctx,
  owner: string,
): Promise<{
  name: string;
  visibility: "private" | "public";
  description: string | null;
}> {
  const b = await ghBody(c.req);
  const name =
    typeof b.name === "string" && validRepoName(b.name)
      ? b.name
      : ghFail(422, "name is missing or invalid", {
          errors: [{ resource: "Repository", field: "name", code: "invalid" }],
        });
  if (
    b.visibility !== undefined &&
    b.visibility !== "public" &&
    b.visibility !== "private"
  )
    ghFail(422, "visibility must be public or private");
  const visibility =
    b.visibility === "public" ||
    (b.visibility === undefined && b.private === false)
      ? "public"
      : "private";
  if (visibility === "public" && owner.toLowerCase() === ACCEPTANCE_ORG)
    ghFail(422, "acceptance repositories are always private");
  return {
    name,
    visibility,
    // None, null and "" all leave the repository without one.
    description: textOrNull(descriptionOf(b.description) ?? ""),
  };
}

/** Create the repository and answer it, 201. Registry 1–2, the Repo DO 1 (2 with a description). */
async function create(
  c: V3Ctx,
  owner: AccountInfo | AccountRef,
  b: {
    name: string;
    visibility: "private" | "public";
    description: string | null;
  },
  grants: NewGrant[] = [],
): Promise<Response> {
  const r = await createRepo(c.env, owner.login, b.name, {
    grants,
    visibility: b.visibility,
  });
  if (r === "exists")
    ghFail(
      422,
      "Repository creation failed: name already exists on this account",
      {
        errors: [
          {
            resource: "Repository",
            field: "name",
            code: "custom",
            message: "name already exists on this account",
          },
        ],
      },
    );
  if (r === "no owner") ghFail(404, "Not Found");
  if (typeof r === "object" && "refused" in r) {
    const g = ghRefusal(r.refused, c.origin);
    ghFail(403, g.message, g.extra);
  }
  const ref = r as RepoRef;
  if (b.description !== null)
    await repoStub(c.env, ref.full).editRepo(
      { description: b.description },
      {
        repo: ref.handle,
        name: c.actor.name,
        kind: c.actor.kind,
        ...(c.actor.id !== undefined ? { id: c.actor.id } : {}),
      },
    );
  return ghJson(
    repoShape(c.origin, {
      id: ref.id,
      owner: {
        id: owner.id,
        login: ref.owner,
        type:
          owner.type === "Organization"
            ? "Organization"
            : owner.type === "Bot"
              ? "Bot"
              : "User",
      },
      name: ref.name,
      visibility: b.visibility,
      description: b.description,
      defaultBranch: null,
      createdAt: Date.now(),
      role: "admin",
      protected: [],
      cloneUrl: `${c.origin}${ref.handle === ref.name ? `/${ref.name}` : `/${ref.owner}/${ref.name}`}.git`,
    }),
    201,
  );
}

/** `POST /user/repos`: a repository the caller owns (people and agents). 3–5 calls. */
async function createUserRepo(c: V3Ctx): Promise<Response> {
  const me =
    c.auth?.account ??
    ghFail(
      422,
      "the administrator token owns no repositories; use POST /orgs/:org/repos",
    );
  // An owned agent (`owner/name`) owns no repositories: it creates in its owner's account, which
  // answers for the work and outlives it, and holds admin there itself (program project/product
  // users-and-agents-2026-12-13.md). Its owner's id and type are on its account: no extra call.
  if (scopedParts(me.login) !== null && me.owner !== null) {
    const owner: AccountRef = {
      login: me.owner,
      id: me.ownerId ?? 0,
      type: me.ownerType === "Organization" ? "Organization" : "User",
      owner: null,
    };
    return create(c, owner, await createBody(c, owner.login), [
      { login: me.login, role: "admin", refs: null, paths: null },
    ]);
  }
  return create(c, me, await createBody(c, me.login));
}

/** `POST /orgs/:org/repos` (org owners, site admins). 5–6 calls. */
async function createOrgRepo(c: V3Ctx): Promise<Response> {
  const v = await orgView(c, param(c, "org"));
  needOwner(v);
  return create(c, v.org, await createBody(c, v.org.login));
}

const T = "/orgs/:org/teams/:team_slug";

export const routes: Route[] = [
  { method: "PATCH", pattern: "/orgs/:org", action: "user", handler: patchOrg },
  {
    method: "GET",
    pattern: "/orgs/:org/members/:username",
    action: "user",
    handler: isMember,
  },
  {
    method: "DELETE",
    pattern: "/orgs/:org/members/:username",
    action: "user",
    handler: removeMember,
  },
  {
    method: "GET",
    pattern: "/orgs/:org/memberships/:username",
    action: "user",
    handler: getMembership,
  },
  {
    method: "PUT",
    pattern: "/orgs/:org/memberships/:username",
    action: "user",
    handler: putMembership,
  },
  {
    method: "DELETE",
    pattern: "/orgs/:org/memberships/:username",
    action: "user",
    handler: removeMember,
  },
  {
    method: "POST",
    pattern: "/orgs/:org/teams",
    action: "user",
    handler: createTeam,
  },
  { method: "GET", pattern: T, action: "user", handler: getTeam },
  { method: "DELETE", pattern: T, action: "user", handler: deleteTeam },
  {
    method: "GET",
    pattern: `${T}/members`,
    action: "user",
    handler: teamMembers,
  },
  {
    method: "GET",
    pattern: `${T}/memberships/:username`,
    action: "user",
    handler: getTeamMembership,
  },
  {
    method: "PUT",
    pattern: `${T}/memberships/:username`,
    action: "user",
    handler: putTeamMembership,
  },
  {
    method: "DELETE",
    pattern: `${T}/memberships/:username`,
    action: "user",
    handler: deleteTeamMembership,
  },
  { method: "GET", pattern: `${T}/repos`, action: "user", handler: teamRepos },
  {
    method: "PUT",
    pattern: `${T}/repos/:owner/:repo`,
    action: "user",
    handler: teamRepoGrant,
  },
  {
    method: "DELETE",
    pattern: `${T}/repos/:owner/:repo`,
    action: "user",
    handler: teamRepoGrant,
  },
  {
    method: "POST",
    pattern: "/user/repos",
    action: "user",
    fineGrained: "create-repository",
    handler: createUserRepo,
  },
  {
    method: "POST",
    pattern: "/orgs/:org/repos",
    action: "user",
    fineGrained: "create-repository",
    handler: createOrgRepo,
  },
];
