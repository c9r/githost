// Organizations, members and teams: /api/orgs (docs/api/accounts.md, "Organizations and teams").
// Each request: one owner-view call to the org's Account DO, then a bounded number of others.
import { createAccount, ensureAcceptanceOrg } from "../accounts/create";
import { addOwners, setMembership } from "../accounts/orgs";
import {
  ACCEPTANCE_ORG,
  invalidLogin,
  slugify,
  validLogin,
  validTeamSlug,
} from "../accounts/names";
import { isRole, type Role } from "../auth/actions";
import { tokenScope } from "../auth/can";
import type { Authenticated } from "../auth/authorize";
import { type Env, json, publicOrigin, accountStubByLogin } from "../env";
import { actorOf } from "../events/emit";
import { body, fail, intParam, optStr, str } from "./http";
import { accountsForWrite } from "../directory/accounts-d1";

/** POST /api/orgs: registry lookup + create (2) + base role + the owners. */
// The creator owns it at once (one call to its memberships copy). Owners a site admin names are
// invited (threat review H6), 3 calls each (the org's DO, theirs, their inbox): 2 keeps org
// create at 10 subrequests at worst. More owners: PUT …/members/:login.
const MAX_OWNERS = 2;

const BASE_ROLES = ["none", "read", "write", "admin"] as const;

const baseRole = (v: unknown): Role | null =>
  v === "none" || v === null
    ? null
    : (BASE_ROLES as readonly unknown[]).includes(v) && isRole(v)
      ? v
      : fail(400, "baseRole must be none, read, write or admin");

const memberRole = (v: unknown): "member" | "owner" =>
  v === undefined || v === "member"
    ? "member"
    : v === "owner" || v === "admin"
      ? "owner"
      : fail(400, "role must be member or owner");

/** `?limit=`: `def` (100) when unset or 0, at most 500. */
const limitParam = (url: URL, def = 100): number => {
  const n = intParam(url.searchParams.get("limit"), def, 500);
  return n === 0 ? def : n;
};

/**
 * A page asked for with one more row than `limit`: the extra one only says there are more, as
 * `Link: <…?after=<the last one>&limit=>; rel="next"` (as /api/v3 says it, docs/api/accounts.md).
 */
function pageOf<T>(
  url: URL,
  rows: readonly T[],
  limit: number,
  key: (r: T) => string,
): Response {
  const res = json(rows.slice(0, limit));
  const last = rows[limit - 1];
  if (rows.length > limit && last !== undefined) {
    const next = new URL(url);
    next.searchParams.set("after", key(last));
    next.searchParams.set("limit", String(limit));
    res.headers.set("link", `<${next.pathname}${next.search}>; rel="next"`);
  }
  return res;
}

/** The teams GET /api/orgs/:org lists (the first, by slug); `teamsMore` says there are more (GET …/teams?after= pages them). */
const ORG_TEAMS_LISTED = 500;

export async function orgRoutes(
  req: Request,
  env: Env,
  url: URL,
  auth: Authenticated,
  parts: string[],
): Promise<Response> {
  const m = req.method;
  const me = auth.subject;
  const by = actorOf(auth.actor.name, auth.actor.kind, me.id);
  if (parts.length === 0 && m === "POST") {
    if (!me.siteAdmin && me.type !== "User")
      fail(403, "only people and administrators create organizations");
    const v = await body(req);
    const login = str(v.login ?? v.name, "login", 100);
    if (!validLogin(login)) fail(400, invalidLogin("invalid login", login));
    const owners = me.siteAdmin ? ((v.owners ?? []) as unknown[]) : [me.login];
    // Each owner is one more DO call (their memberships copy): capped to stay within the budget.
    if (
      !Array.isArray(owners) ||
      owners.length > MAX_OWNERS ||
      !owners.every((o) => typeof o === "string")
    )
      fail(400, `owners must be a list of at most ${MAX_OWNERS} logins`);
    const found =
      owners.length > 0 ? await accountsForWrite(env, owners as string[]) : [];
    if (found.length !== owners.length || found.some((a) => a.type !== "User"))
      fail(422, "owners must be existing people");
    const role = v.baseRole === undefined ? "read" : baseRole(v.baseRole);
    const id = await createAccount(env, {
      login,
      type: "Organization",
      name: optStr(v.fullName, "fullName", 200) ?? "",
      bio: optStr(v.bio, "bio", 160) ?? "",
      baseRole: role,
    });
    if (id === undefined) fail(409, "name taken");
    const org = accountStubByLogin(env, login);
    if (v.baseRole !== undefined) await org.setBaseRole(role, by);
    // Only the creator joins at once; anyone else a site admin names is invited to own it.
    const self = found.filter(
      (o) => o.login.toLowerCase() === me.login.toLowerCase(),
    );
    if (self.length > 0)
      await addOwners(
        env,
        login,
        self.map((o) => o.login),
        by,
      );
    const others = found.filter((o) => !self.includes(o));
    const origin = publicOrigin(env, url);
    // Loaded here, not at the top (an import cycle through the v3 router).
    const { inviteMemberOrAdd } = await import("./v3-invitations");
    for (const o of others)
      await inviteMemberOrAdd(
        { env, subject: me, origin },
        { id: id!, login },
        o,
        "owner",
        by,
      );
    return json(
      {
        login,
        id,
        type: "Organization",
        baseRole: role ?? "none",
        owners: self.map((o) => o.login),
        invited: others.map((o) => o.login),
      },
      201,
    );
  }
  // A missing segment and an empty one (`/api/orgs/x/`, `x//members`) are both none.
  const [name, a, b, c, d] = parts.map((s) => (s === "" ? undefined : s));
  if (name === undefined) return fail(404, "not found");
  if (name.toLowerCase() === ACCEPTANCE_ORG) await ensureAcceptanceOrg(env);
  const org = accountStubByLogin(env, name);
  // The anonymous subject's login is empty: it asks as no one.
  const view = await org.ownerView(me.login === "" ? null : me.login);
  if (view === null || view.type !== "Organization")
    return fail(404, "no such organization");
  const isOwner = me.siteAdmin || view.membership?.role === "owner";
  const isMember = isOwner || view.membership !== null;
  const manage = () => {
    if (!isOwner)
      fail(
        isMember ? 403 : 404,
        isMember ? "organization owners only" : "no such organization",
      );
  };
  if (a === undefined && m === "GET") {
    const p = (await org.profile())!;
    const out: Record<string, unknown> = {
      login: p.login,
      id: p.id,
      type: p.type,
      name: p.name,
      createdAt: p.createdAt,
    };
    if (isMember) {
      out.baseRole = p.baseRole ?? "none";
      out.role = view.membership?.role ?? (me.siteAdmin ? "admin" : null);
      const teams = await org.teams("", ORG_TEAMS_LISTED + 1);
      out.teams = teams.slice(0, ORG_TEAMS_LISTED);
      if (teams.length > ORG_TEAMS_LISTED) out.teamsMore = true;
    }
    return json(out);
  }
  if (a === undefined && m === "PATCH") {
    manage();
    const v = await body(req);
    const role = baseRole(v.baseRole);
    await org.setBaseRole(role, by);
    return json({ login: view.login, baseRole: role ?? "none" });
  }
  if (a === "members") {
    if (b === undefined && m === "GET") {
      if (!isMember) fail(404, "no such organization");
      const limit = limitParam(url);
      return pageOf(
        url,
        await org.members(url.searchParams.get("after") ?? "", limit + 1),
        limit,
        (r) => r.login,
      );
    }
    if (b !== undefined && c === undefined && (m === "PUT" || m === "DELETE")) {
      manage();
      if (m === "DELETE")
        return (await setMembership(env, view.login, b, null, by))
          ? new Response(null, { status: 204 })
          : fail(404, "not a member");
      const role = memberRole((await body(req)).role);
      // The org's id comes with them, from the same directory call.
      const both = await accountsForWrite(env, [b, view.login]);
      const acct = both.find((x) => x.login.toLowerCase() === b.toLowerCase());
      const orgId = both.find(
        (x) => x.login.toLowerCase() === view.login.toLowerCase(),
      )!.id;
      if (acct === undefined || acct.type === "Organization")
        return fail(404, "no such user or agent");
      // Threat review H6, as on /api/v3: invited unless they may join at once.
      const { inviteMemberOrAdd } = await import("./v3-invitations");
      const out = await inviteMemberOrAdd(
        { env, subject: me, origin: publicOrigin(env, url) },
        { id: orgId, login: view.login },
        acct,
        role,
        by,
      );
      if ("invitation" in out)
        return json(
          {
            login: acct.login,
            role,
            state: "pending",
            invitation: out.invitation.id,
          },
          201,
        );
      return json({ login: acct.login, role });
    }
  }
  if (a === "teams") {
    if (b === undefined && m === "GET") {
      if (!isMember) fail(404, "no such organization");
      // By slug, `after` the last one; 500 when no limit is asked, all there was before paging.
      const limit = limitParam(url, 500);
      return pageOf(
        url,
        await org.teams(url.searchParams.get("after") ?? "", limit + 1),
        limit,
        (t) => t.slug,
      );
    }
    if (b === undefined && m === "POST") {
      manage();
      const v = await body(req);
      const tname = str(v.name, "name", 100);
      const slug = optStr(v.slug, "slug", 100) ?? slugify(tname);
      if (!validTeamSlug(slug)) fail(400, "invalid slug");
      const made = await org.createTeam(slug, tname, by);
      if (made === "taken") fail(409, "team exists");
      if (made === "agent")
        fail(409, `an agent of this organization is called ${slug}`);
      return json({ slug, name: tname }, 201);
    }
    if (b !== undefined && c === undefined && m === "DELETE") {
      manage();
      return (await org.deleteTeam(b, by))
        ? new Response(null, { status: 204 })
        : fail(404, "no such team");
    }
    if (b !== undefined && c === "repos" && d === undefined && m === "GET") {
      if (!isMember) fail(404, "no such organization");
      const limit = limitParam(url);
      const rs = await org.teamRepos(
        b,
        url.searchParams.get("after") ?? "",
        limit + 1,
        // A fine-grained token limited to some repositories lists only those, like every list.
        tokenScope(me.token),
      );
      return rs === null
        ? fail(404, "no such team")
        : pageOf(url, rs, limit, (r) => r.repo);
    }
    if (b !== undefined && c === "members" && d === undefined && m === "GET") {
      if (!isMember) fail(404, "no such organization");
      const limit = limitParam(url, 500);
      const ms = await org.teamMembers(
        b,
        url.searchParams.get("after") ?? "",
        limit + 1,
      );
      return ms === null
        ? fail(404, "no such team")
        : pageOf(url, ms, limit, (r) => r.login);
    }
    if (
      b !== undefined &&
      c === "members" &&
      d !== undefined &&
      (m === "PUT" || m === "DELETE")
    ) {
      manage();
      if (m === "DELETE")
        return (await org.removeTeamMember(b, d, by))
          ? new Response(null, { status: 204 })
          : fail(404, "not on the team");
      const r = await org.addTeamMember(b, d, by);
      if (r === "no team") fail(404, "no such team");
      if (r === "not a member")
        fail(422, `${d} is not a member of ${view.login}; add them first`);
      return json({ slug: b, login: d });
    }
  }
  return fail(404, "not found");
}
