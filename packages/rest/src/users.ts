// Users (docs/api/v3.md): `GET /users/:username`, `GET /users/:username/repos` and
// `GET /user/repos`, ported from the gateway's api/v3-accounts.ts. A person's and an org's
// profile is their Account object's; an owned agent (`owner/name`) has no directory row and is
// resolved on its owner's Account object. Repositories come from the owner's Tenant, which
// answers only those the caller reaches.

import { getAccount } from "@githost/auth/account-client";
import type { View as AccountView } from "@githost/auth/account";
import { getTree, resolveAgent } from "@githost/auth/agents-client";
import { accountsByIds } from "@githost/directory/read";
import { orgShape } from "@githost/github-shapes/orgs";
import { repoListShape } from "@githost/github-shapes/repos";
import { textOrNull } from "@githost/github-shapes/time";
import { fullUser, type Account } from "@githost/github-shapes/users";
import { repos as readRepos } from "@githost/repo/reads";
import type { Deps } from "./deps.ts";
import { tenantRepoPage } from "./listing.ts";
import { agentTree } from "./tree.ts";
import {
  accountNamed,
  cloneUrl,
  notFound,
  shapeAccount,
  splitAgentLogin,
} from "./names.ts";
import {
  cursorOf,
  emptyPage,
  keyOf,
  limitOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getUser: 5,
  userRepos: 2,
  accountRepos: 2,
} as const;

/** A profile's fields the shapes read; the public view has no siteAdmin, so it reads as false. */
const profileOf = (v: AccountView) => ({
  siteAdmin: "siteAdmin" in v ? v.siteAdmin : false,
  name: textOrNull(v.name),
  bio: textOrNull(v.bio),
  createdAt: v.createdAt,
});

/** An owned agent's owner account and its key on the owner's object. 2 calls. */
async function agentNamed(deps: Deps, owner: string, name: string) {
  const o = await accountNamed(deps, owner);
  const key = await resolveAgent(deps.auth, { accountId: o.id }, name);
  return { owner: o, key };
}

/**
 * `GET /users/:username`: a person's full user, an organization as the gateway answers it here
 * (its non-member view), or an owned agent by `owner/name` with its tree (tree.ts). Calls:
 * directory accountByLogin, then auth getAccount (2); for an agent, directory accountByLogin of
 * the owner, auth resolveAgent on the owner, then auth getAccount (the profile: the tree has none)
 * and getTree on the agent together, then the directory batch of the tree's names (5).
 */
export async function getUser(deps: Deps, login: string) {
  if (login.includes("/")) {
    const parts = splitAgentLogin(login);
    if (parts === undefined) throw notFound();
    const { owner, key } = await agentNamed(deps, parts.owner, parts.name);
    const ref = { accountId: key.accountId };
    const [view, tree] = await Promise.all([
      getAccount(deps.auth, ref),
      getTree(deps.auth, ref),
    ]);
    return {
      ...fullUser(deps.origin, {
        id: key.accountId,
        login: key.login,
        type: "Bot",
        owner: { login: owner.login, type: owner.type },
        ...profileOf(view),
      }),
      ...(await agentTree(deps, tree)),
    };
  }
  const a = await accountNamed(deps, login);
  const view = await getAccount(deps.auth, { accountId: a.id });
  if (a.type === "Organization")
    return orgShape(
      deps.origin,
      { id: a.id, login: a.login, name: view.name, createdAt: view.createdAt },
      // GitHub's /users/:org answers the org as anyone sees it, whoever asks.
      { member: false, role: null, baseRole: null },
    );
  return fullUser(deps.origin, {
    id: a.id,
    login: a.login,
    type: "User",
    ...profileOf(view),
  });
}

/**
 * `GET /users/:username/repos` (an org's too, as GitHub): the account's repositories the caller
 * reaches, by name. An owned agent owns none. Calls: directory accountByLogin, then Tenant
 * listRepos at the owner (2); for an agent, directory accountByLogin and auth resolveAgent (2).
 */
export async function userRepos(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const limit = limitOf(q);
  const after = keyOf(q, "name");
  if (login.includes("/")) {
    const parts = splitAgentLogin(login);
    if (parts === undefined) throw notFound();
    await agentNamed(deps, parts.owner, parts.name);
    return emptyPage();
  }
  return tenantRepoPage(deps, await accountNamed(deps, login), after, limit);
}

/**
 * `GET /user/repos`: the repositories the caller reads, their own and those their orgs and grants
 * reach, from repo's merged reads. None for an anonymous caller (0 calls). Calls: repo
 * readRepos, then directory accountsByIds for the page's owners (2).
 */
export async function accountRepos(
  deps: Deps,
  q: PageQuery,
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const limit = limitOf(q);
  const after = keyOf(q, "reads");
  if (deps.viewer === undefined) return emptyPage();
  const answer = await readRepos(deps.reads, {
    cursor: after ?? null,
    limit,
  });
  const owners = await accountsByIds(
    deps.directory,
    answer.repos.map((r) => r.ownerId),
  );
  const items: ReturnType<typeof repoListShape>[] = [];
  for (const r of answer.repos) {
    const o = owners.get(r.ownerId);
    // An owner the directory no longer has (a deletion in flight) leaves its repository out.
    if (o === undefined) continue;
    const owner: Account = shapeAccount(o);
    items.push(
      repoListShape(r, {
        origin: deps.origin,
        owner,
        cloneUrl: cloneUrl(deps.origin, o.login, r.name),
      }),
    );
  }
  return {
    items,
    next: answer.cursor === null ? null : cursorOf("reads", answer.cursor),
  };
}
