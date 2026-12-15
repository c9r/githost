import { repoStub, type Env } from "../env";

/** A fork's parent as the fork recorded it (Repo.forkInfo). */
export interface ForkParent {
  readonly parent: string | null;
  readonly parentId: number | null;
}

/**
 * Whether a repository with parent `f` may be made public: a fork of a private repository stays
 * private, as on GitHub, since making it public would publish the parent's history to everyone
 * (hardening.md M1). The parent is asked as it is now (1 call); a parent that is gone, or whose
 * name a later repository took, counts as private. Repo.setVisibility asks it, so no route that
 * changes visibility can skip it.
 */
export async function mayGoPublic(env: Env, f: ForkParent): Promise<boolean> {
  if (f.parent === null) return true;
  const parent = await repoStub(env, f.parent).policy(null);
  const same =
    parent !== null && (f.parentId === null || parent.id === f.parentId);
  return same && parent.visibility === "public";
}

export const FORK_STAYS_PRIVATE =
  "a fork of a private repository can't be made public";
