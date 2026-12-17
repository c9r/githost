// An owner's side of its Projects (program projects/design/idb-projects/PROJECTS-V2.md): who someone is
// to the owner, which a Project asks to decide its roles, and making a Project, numbered in the
// directory and then constructed. The Project decides everything after that.
import { reads } from "@githost/directory/d1";
import { isAgentId } from "@githost/directory/read";
import * as DirectoryProjects from "@githost/directory/projects";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type { Principal as ClaimsPrincipal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as ProjectsClient from "../../projects/projects-client.ts";
import * as Projects from "../../projects/projects.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";

/**
 * The level of GitHub's org-wide `organization_projects` an agent's grant and token both give it (an
 * expired grant gives none). Org-wide: their repositories don't narrow it.
 */
function orgProjects(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): "read" | "write" | undefined {
  const grant = access.grant;
  if (
    grant !== null &&
    grant.expiresAt !== null &&
    grant.expiresAt <= Date.now()
  )
    return undefined;
  let level: "read" | "write" | undefined = "write";
  for (const scopes of [grant?.scopes, p.token?.scopes]) {
    if (scopes === undefined) continue;
    const has = scopes["organization_projects"];
    if (has === undefined) return undefined;
    if (has === "read") level = "read";
  }
  return level;
}

/**
 * Whether an agent is the org's: the org's own (it owns the agent) or inside it (its chain, grant
 * and token, isInside).
 */
const orgAgent = (access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean =>
  p.kind === "agent" &&
  (p.owner === access.context.entity.tenantId ||
    TenantAuth.isInside(access, p));

/**
 * The caller's standing here, as this Tenant judges its own people: a person's Tenant counts them and
 * their agents as its owner; an org's owners own it and its members are members. An org's agent
 * (orgAgent) stands by its grant's `organization_projects`, as GitHub's fine-grained tokens do: write
 * a member (an owner, with the org's admin rights: orgAdmin), read a reader (read only, whatever the base role). Without it, one the org owns is still
 * a reader; another is outside. Anyone else is outside.
 */
function standing(access: Tenant.ContextAccess): Projects.ProjectStanding {
  const p = TenantAuth.principalOf(access);
  const held = standingHeld(access, p);
  if (p.kind === "agent" || p.token === null || held === "outside") return held;
  // A person on a fine-grained token stands by its Projects permission, as on GitHub: write keeps
  // the standing, read reads, and without it they stand outside.
  const level = tokenProjects(access, p);
  if (level === "write") return held;
  if (level === "read") return held === "owner" ? "owner-reader" : "reader";
  return "outside";
}

/**
 * What a person's fine-grained token gives here: its organization_projects at an org. GitHub has no
 * user permission for Projects, so at a person's own Tenant it gives none.
 */
const tokenProjects = (
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): "read" | "write" | undefined =>
  access.context.entity.kind === "User"
    ? undefined
    : p.token?.scopes["organization_projects"];

/**
 * The cap on what a collaborator's role gives the caller: an agent's grant and token, and a person's
 * fine-grained token, by their Projects permission ("none" without it); null for a full credential.
 */
function collaboratorCap(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): Projects.StandingAnswer["cap"] {
  if (p.kind === "agent")
    return access.grant === null && p.token === null
      ? null
      : (orgProjects(access, p) ?? "none");
  return p.token === null ? null : (tokenProjects(access, p) ?? "none");
}

/**
 * Whether an org's agent holds the org's admin rights, as the org's other admin acts judge them
 * (reach-ops invitations: `administration: write` on a token and grant for every repository), and
 * capped by its people as an agent's roles are: its person, when a person owns it, and every person
 * in its chain must be the org's owners. A maker who is only a member makes no admin (rev-auth,
 * githost#133). An org's owners are admins of every Project in it, as on GitHub.
 */
function orgAdmin(access: Tenant.ContextAccess, p: ClaimsPrincipal): boolean {
  if (
    TenantAuth.refusalWithin(access, p, null, "administration", "write") !==
    null
  )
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

/** The standing the caller's account holds here, before a person's token narrows it. */
function standingHeld(
  access: Tenant.ContextAccess,
  p: ClaimsPrincipal,
): Projects.ProjectStanding {
  const kind = access.context.entity.kind;
  if (TenantAuth.isOwner(access, p)) return "owner";
  if (kind !== "User" && p.kind === "agent") {
    if (!orgAgent(access, p)) return "outside";
    const level = orgProjects(access, p);
    if (level === "write") return orgAdmin(access, p) ? "owner" : "member";
    // The org's own agents read its Projects by default, as its members do (product-head): they're
    // part of the org. Write stays explicit, and so does a person's agent working inside it.
    if (level === "read" || p.owner === access.context.entity.tenantId)
      return "reader";
    return "outside";
  }
  if (!TenantAuth.isInside(access, p)) return "outside";
  return kind === "User" ? "owner" : "member";
}

/**
 * POST /projects/standing: the caller's standing, the cap on a collaborator's role (collaboratorCap),
 * and which of `repos` (a Project's items'
 * repositories) the caller reads here, as GET /reach/role judges it: an agent's chain, grant and token
 * narrow it; a public one for anyone, signed out too. A repository that isn't this Tenant's isn't
 * read here. A Project redacts an item whose repository isn't in it. No subrequests.
 */
function standingWith(
  access: Tenant.ContextAccess,
  repos: readonly number[],
): Projects.StandingAnswer {
  if (repos.length > Projects.MAX_STANDING_REPOS)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `at most ${String(Projects.MAX_STANDING_REPOS)} repositories`,
    });
  const read = ReachSql.rankOf("read");
  const unique = [...new Set(repos)];
  if (!TenantAuth.isPrincipal(access))
    return {
      standing: "outside",
      cap: null,
      readable: unique.filter(
        (id) => ReachSql.publicRankOn(access.context.sql, id) >= read,
      ),
    };
  const p = TenantAuth.principalOf(access);
  return {
    standing: standing(access),
    cap: collaboratorCap(access, p),
    readable: unique.filter(
      (id) =>
        TenantAuth.rankWithin(access, p, id, { public: true, direct: true }) >=
        read,
    ),
  };
}

/** POST /projects's body: the title, and the owner's login as the front named it. */
interface ProjectMake {
  readonly title: string;
  readonly ownerLogin: string;
}

/**
 * createProjectV2: anyone inside (an org's members, as GitHub lets them by default; an org's agent
 * with organization_projects:write). The Project is the owner's; the caller is its creator. The directory
 * numbers it (1), then the Project is made (1); if that fails, the number's row goes again (1).
 */
async function create(
  access: Tenant.ContextAccess,
  make: ProjectMake,
): Promise<Projects.ProjectVal> {
  const p = TenantAuth.principalOf(access);
  const s = standing(access);
  if (s === "outside") return TenantAuth.notFound();
  if (s === "reader" || s === "owner-reader")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "This grant reads the organization's Projects: making one takes organization_projects:write",
    });
  const title = make.title.trim();
  if (title === "" || title.length > 256)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "title must be 1 to 256 characters",
    });
  const { env, entity } = access.context;
  const writer = {
    reads: reads(env.directory),
    expected: DIRECTORY_MIGRATIONS.length,
  };
  const claimed = await DirectoryProjects.claimProject(writer, {
    ownerId: entity.tenantId,
    title,
  });
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "projects", for: p.id },
    rid: crypto.randomUUID(),
  });
  try {
    return await ProjectsClient.create(
      { ProjectDomain: env.ProjectDomain, token },
      {
        id: claimed.id,
        ownerId: entity.tenantId,
        ownerLogin: make.ownerLogin,
        ownerType: entity.kind,
        number: claimed.number,
        title,
        creator: {
          id: p.id,
          login: p.login,
          type: p.kind === "agent" ? "Bot" : "User",
        },
      },
    );
  } catch (error) {
    await DirectoryProjects.releaseProject(writer, claimed.id);
    throw error;
  }
}

export type { ProjectMake };
export { create, standing, standingWith };
