// Organizations, members and teams: /api/orgs (docs/API.md, "Organizations and teams").
// Each request: one owner-view call to the org's Account DO, then a bounded number of others.
import { createAccount, ensureAcceptanceOrg } from "../accounts/create";
import { ACCEPTANCE_ORG, slugify, validLogin, validTeamSlug } from "../accounts/names";
import { isRole, type Role } from "../auth/actions";
import type { Authenticated } from "../auth/authorize";
import { accountStub, type Env, json, registry } from "../env";
import { body, fail, intParam, optStr, str } from "./http";

const BASE_ROLES = ["none", "read", "write", "admin"] as const;

const baseRole = (v: unknown): Role | null =>
  v === "none" || v === null ? null : (BASE_ROLES as readonly unknown[]).includes(v) && isRole(v) ? v : fail(400, "baseRole must be none, read, write or admin");

const memberRole = (v: unknown): "member" | "owner" =>
  v === undefined || v === "member" ? "member" : v === "owner" || v === "admin" ? "owner" : fail(400, "role must be member or owner");

export async function orgRoutes(req: Request, env: Env, url: URL, auth: Authenticated, parts: string[]): Promise<Response> {
  const m = req.method;
  const me = auth.subject;
  if (parts.length === 0 && m === "POST") {
    if (!me.siteAdmin && me.type !== "User") fail(403, "only people and administrators create organizations");
    const v = await body(req);
    const login = str(v.login ?? v.name, "login", 100);
    if (!validLogin(login)) fail(400, "invalid login");
    const owners = me.siteAdmin ? ((v.owners ?? []) as unknown[]) : [me.login];
    if (!Array.isArray(owners) || owners.length > 20 || !owners.every((o) => typeof o === "string")) fail(400, "owners must be a list of at most 20 logins");
    const found = owners.length ? await registry(env).accounts(owners as string[]) : [];
    if (found.length !== owners.length || found.some((a) => a.type !== "User")) fail(422, "owners must be existing people");
    const role = v.baseRole === undefined ? "read" : baseRole(v.baseRole);
    const id = await createAccount(env, { login, type: "Organization", name: optStr(v.fullName, "fullName", 200) ?? "", baseRole: role });
    if (id === null) fail(409, "name taken");
    const org = accountStub(env, login);
    if (v.baseRole !== undefined) await org.setBaseRole(role);
    for (const o of found) await org.setMember(o.login, "owner");
    return json({ login, id, type: "Organization", baseRole: role ?? "none", owners: found.map((o) => o.login) }, 201);
  }
  const name = parts[0];
  if (!name) fail(404, "not found");
  if (name.toLowerCase() === ACCEPTANCE_ORG) await ensureAcceptanceOrg(env);
  const org = accountStub(env, name);
  const view = await org.ownerView(me.login || null);
  if (!view || view.type !== "Organization") fail(404, "no such organization");
  const isOwner = me.siteAdmin || view!.membership?.role === "owner";
  const isMember = isOwner || !!view!.membership;
  const manage = () => {
    if (!isOwner) fail(isMember ? 403 : 404, isMember ? "organization owners only" : "no such organization");
  };
  const [, a, b, c, d] = parts;

  if (!a && m === "GET") {
    const p = (await org.profile())!;
    const out: Record<string, unknown> = { login: p.login, id: p.id, type: p.type, name: p.name, createdAt: p.createdAt };
    if (isMember) {
      out.baseRole = p.baseRole ?? "none";
      out.role = view!.membership?.role ?? (me.siteAdmin ? "admin" : null);
      out.teams = await org.teams();
    }
    return json(out);
  }
  if (!a && m === "PATCH") {
    manage();
    const v = await body(req);
    const role = baseRole(v.baseRole);
    await org.setBaseRole(role);
    return json({ login: view!.login, baseRole: role ?? "none" });
  }
  if (a === "members") {
    if (!b && m === "GET") {
      if (!isMember) fail(404, "no such organization");
      const limit = intParam(url.searchParams.get("limit"), 100, 500) || 100;
      return json(await org.members(url.searchParams.get("after") ?? "", limit));
    }
    if (b && !c && (m === "PUT" || m === "DELETE")) {
      manage();
      if (m === "DELETE") return (await org.removeMember(b)) ? new Response(null, { status: 204 }) : fail(404, "not a member");
      const role = memberRole((await body(req)).role);
      const [acct] = await registry(env).accounts([b]);
      if (!acct || acct.type === "Organization") fail(404, "no such user or agent");
      await org.setMember(acct!.login, role);
      return json({ login: acct!.login, role });
    }
  }
  if (a === "teams") {
    if (!b && m === "GET") {
      if (!isMember) fail(404, "no such organization");
      return json(await org.teams());
    }
    if (!b && m === "POST") {
      manage();
      const v = await body(req);
      const tname = str(v.name, "name", 100);
      const slug = optStr(v.slug, "slug", 100) ?? slugify(tname);
      if (!validTeamSlug(slug)) fail(400, "invalid slug");
      if (!(await org.createTeam(slug, tname))) fail(409, "team exists");
      return json({ slug, name: tname }, 201);
    }
    if (b && !c && m === "DELETE") {
      manage();
      return (await org.deleteTeam(b)) ? new Response(null, { status: 204 }) : fail(404, "no such team");
    }
    if (b && c === "members" && !d && m === "GET") {
      if (!isMember) fail(404, "no such organization");
      const ms = await org.teamMembers(b);
      return ms ? json(ms) : fail(404, "no such team");
    }
    if (b && c === "members" && d && (m === "PUT" || m === "DELETE")) {
      manage();
      if (m === "DELETE") return (await org.removeTeamMember(b, d)) ? new Response(null, { status: 204 }) : fail(404, "not on the team");
      const r = await org.addTeamMember(b, d);
      if (r === "no team") fail(404, "no such team");
      if (r === "not a member") fail(422, `${d} is not a member of ${view!.login}; add them first`);
      return json({ slug: b, login: d });
    }
  }
  return fail(404, "not found");
}
