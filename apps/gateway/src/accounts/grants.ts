// A team's grant on a repository in two places: the Repo DO's team_grants (the truth, which
// can() reads) and the org's team_repos copy (GET /orgs/:org/teams/:slug/repos). The org is
// written first, and refuses a team it doesn't have.
import type { Role } from "../auth/actions";
import { type Env, repoStub, accountStubByLogin } from "../env";
import type { Actor } from "../repo";
import type { RepoName } from "./names";

/** Grant (or, with null, remove) `slug`'s role on `repo`, owned by the org. 2 calls. */
export async function setTeamGrant(
  env: Env,
  repo: RepoName,
  slug: string,
  role: Role | null,
  by?: Actor,
): Promise<"ok" | "no team"> {
  const t = await accountStubByLogin(env, repo.owner).recordTeamRepo(
    slug,
    repo.full,
    role,
  );
  if (t === "no team") return "no team";
  await repoStub(env, repo.full).setTeamGrant(slug, role, by, t.id);
  return "ok";
}
