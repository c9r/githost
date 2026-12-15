// Creating accounts and repositories: claim the name in D1 (src/directory/), then set up the
// Durable Object. A fixed handful of calls each, whatever the program's size.
import type { Role } from "../auth/actions";
import { type Env, repoStub, accountStub, accountStubByLogin } from "../env";
import type { Actor } from "../repo";
import type { Collaborator } from "../repo/access";
import type { AccountType } from "./account";
import type { AgentGrant, ChainLink } from "../auth/can";
import { anyLimits } from "../plans/plans-config";
import type { Refusal } from "../plans/plans";
import {
  ACCEPTANCE_ORG,
  type RepoName,
  repoName,
  type RepoRef,
  repoRef,
} from "./names";
import { createAccountWithOwner } from "../directory/accounts-d1";
import {
  createRepo as claimRepo,
  markDeleting,
  releaseRepo,
  settleRepo,
  unmarkDeleting,
} from "../directory/repos-d1";

export async function createAccount(
  env: Env,
  a: {
    login: string;
    type: AccountType;
    name?: string | undefined;
    bio?: string | undefined;
    owner?: string | undefined;
    siteAdmin?: boolean | undefined;
    baseRole?: Role | null | undefined;
    /** V2: an agent's creator, grant and chain (creator first); none for a root. */
    creator?: { id: number; login: string } | undefined;
    grant?: AgentGrant | undefined;
    chain?: ChainLink[] | undefined;
    /** V9: an agent's budget, micro-dollars. */
    budget?: number | undefined;
  },
): Promise<number | undefined> {
  const made = await createAccountWithOwner(env, {
    login: a.login,
    type: a.type,
    owner: a.owner,
    siteAdmin: a.siteAdmin,
    creatorId: a.creator?.id,
  });
  if (made === undefined) return undefined;
  await accountStub(env, { id: made.id, login: a.login }).create({
    ...a,
    id: made.id,
    ownerId: made.ownerId,
    ownerType: made.ownerType,
    tenant: made.tenant,
  });
  return made.id;
}

/** The built-in org's Account DO, made on first use (its directory row exists from the start, migration 0012). */
export async function ensureAcceptanceOrg(env: Env): Promise<void> {
  await accountStubByLogin(env, ACCEPTANCE_ORG).create({
    id: 1,
    login: ACCEPTANCE_ORG,
    type: "Organization",
    name: "Acceptance",
    baseRole: null,
  });
}

export interface NewGrant {
  login: string;
  role: Role;
  refs: string[] | null;
  /** Folders and files its writes are narrowed to (null: every path). */
  paths: string[] | null;
}

export async function createRepo(
  env: Env,
  owner: string,
  name: string,
  o: {
    grants: NewGrant[];
    visibility?: "private" | "public";
    protected?: string[];
    ownedBy?: { logins: string[]; ownerless: boolean };
    /** Who creates it; the repository's handle is filled in once the directory names it. */
    by: Omit<Actor, "repo">;
  },
): Promise<
  | RepoRef
  | "exists"
  | "no owner"
  | { refused: Refusal }
  | { notOwned: string[] }
> {
  const handle = repoName(owner, name).handle;
  // Plans: the owner's repository limit, asked only when some plan has one (1 call).
  const limit = anyLimits(env, "repositories")
    ? await accountStubByLogin(env, owner).repoLimit()
    : null;
  const r = await claimRepo(env, {
    owner,
    name,
    handle,
    grantees: o.grants.map((g) => g.login),
    max: limit?.max,
    ownedBy: o.ownedBy,
    visibility: o.visibility ?? "private",
  });
  if ("error" in r)
    return r.error === "limit"
      ? { refused: limit!.refusal }
      : r.error === "not owned"
        ? { notOwned: r.logins }
        : r.error;
  const rn = repoRef(repoName(r.owner.login, name), r.id);
  const byLogin = new Map(r.grantees.map((a) => [a.login.toLowerCase(), a]));
  const collaborators: Collaborator[] = o.grants.map((g) => ({
    ...g,
    type: byLogin.get(g.login.toLowerCase())?.type ?? "Bot",
    id: byLogin.get(g.login.toLowerCase())?.id ?? null,
  }));
  await repoStub(env, rn.full).initRepo(
    {
      id: r.id,
      owner: r.owner.login,
      ownerType: r.owner.type,
      ownerId: r.owner.id,
      tenant: r.tenant,
      name,
      visibility: o.visibility ?? "private",
      protected: o.protected ?? [],
      createdAt: Date.now(),
    },
    rn.handle,
    collaborators,
    { ...o.by, repo: rn.handle },
  );
  // Ready from here; a request that ends before this leaves it to the sweep (src/directory/sweep.ts).
  await settleRepo(env, r.id);
  return rn;
}

/**
 * Delete a repository: its row is marked `deleting` (so the name stays taken), the Repo DO deletes
 * (so it answers 404 from then on), then the row and, for an org's repository, the org's team lists
 * go, those two in parallel. 4 calls. "busy": the Repo DO couldn't send its events (the queue
 * refused) or, with plans, couldn't tell the owner's account; the row is `ready` again, nothing was
 * deleted, and the caller answers 503 with Retry-After. A request that ends partway leaves the row
 * `deleting`, and the sweep finishes it.
 */
export async function deleteRepo(
  env: Env,
  repo: RepoName,
  ownerType: string,
  by: Actor,
): Promise<"ok" | "missing" | "busy"> {
  const row = await markDeleting(env, repo.full.toLowerCase());
  if (row === undefined) return "missing";
  const r = await repoStub(env, repo.full).deleteRepo(by);
  if (r === "busy") {
    await unmarkDeleting(env, row.id);
    return r;
  }
  await Promise.all([
    releaseRepo(env, row.id),
    ownerType === "Organization"
      ? accountStubByLogin(env, repo.owner).forgetRepo(repo.full)
      : null,
  ]);
  return r;
}
