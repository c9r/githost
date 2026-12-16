// An owner's side of its Projects (program projects/design/idb-projects/PROJECTS-V2.md): who someone is
// to the owner, which a Project asks to decide its roles, and making a Project, numbered in the
// directory and then constructed. The Project decides everything after that.
import { reads } from "@githost/directory/d1";
import * as DirectoryProjects from "@githost/directory/projects";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as ProjectsClient from "../../projects/projects-client.ts";
import type * as Projects from "../../projects/projects.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";

/**
 * The caller's standing here, as this Tenant judges its own people: a person's Tenant counts them and
 * their agents as its owner; an org's owners own it and its members (an agent by its chain, grant
 * and token, isInside) are members. Anyone else is outside.
 */
function standing(access: Tenant.ContextAccess): Projects.ProjectStanding {
  const p = TenantAuth.principalOf(access);
  const kind = access.context.entity.kind;
  if (TenantAuth.isOwner(access, p)) return "owner";
  if (!TenantAuth.isInside(access, p)) return "outside";
  return kind === "User" ? "owner" : "member";
}

/** POST /projects's body: the title, and the owner's login as the front named it. */
interface ProjectMake {
  readonly title: string;
  readonly ownerLogin: string;
}

/**
 * createProjectV2: anyone inside (an org's members, as GitHub lets them by default). The directory
 * numbers it (1), then the Project is made (1); if that fails, the number's row goes again (1).
 */
async function create(
  access: Tenant.ContextAccess,
  make: ProjectMake,
): Promise<Projects.ProjectVal> {
  const p = TenantAuth.principalOf(access);
  if (standing(access) === "outside") return TenantAuth.notFound();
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
export { create, standing };
