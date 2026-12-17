// Users (docs/api/v3.md): `GET /users/:username`, `GET /users/:username/repos` and
// `GET /user/repos`, ported from the gateway's api/v3-accounts.ts. A person's and an org's
// profile is their Account object's; an owned agent (`owner/name`) has no directory row and is
// resolved on its owner's Account object. Repositories come from the owner's Tenant, which
// answers only those the caller reaches.

import { MAX_MERGED_SKIP } from "@githost/lib/page-skip";
import {
  getAccount,
  setSiteAdmin,
  updateProfile,
} from "@githost/auth/account-client";
import type { View as AccountView } from "@githost/auth/account";
import { getTree } from "@githost/auth/agents-client";
import {
  accountsByIds,
  agentsByLogins,
  isAgentId,
} from "@githost/directory/read";
import { orgShape } from "@githost/github-shapes/orgs";
import { repoListShape } from "@githost/github-shapes/repos";
import { iso, textOrNull } from "@githost/github-shapes/time";
import {
  fullUser,
  type Account,
  type AgentOwner,
} from "@githost/github-shapes/users";
import { repos as readRepos } from "@githost/repo/reads";
import { invalid, text, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { tenantRepoPage } from "./listing.ts";
import { agentTree } from "./tree.ts";
import {
  accountNamed,
  signedIn,
  cloneUrl,
  notFound,
  shapeAccount,
  splitAgentLogin,
} from "./names.ts";
import {
  cursorOf,
  emptyPage,
  keyOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getViewer: 2,
  getUser: 4,
  userRepos: 2,
  accountRepos: 2,
  updateViewer: 2,
  putSiteAdmin: 2,
} as const;

/** A profile's fields the shapes read; the public view has no siteAdmin, so it reads as false. */
const profileOf = (v: AccountView) => ({
  siteAdmin: "siteAdmin" in v ? v.siteAdmin : false,
  name: textOrNull(v.name),
  bio: textOrNull(v.bio),
  createdAt: v.createdAt,
});

/**
 * An owned agent by its `owner/name`, retired or not, from the directory (1 call): retiring an
 * agent ends its work, not who it was, so its profile stays readable wherever its name is on the
 * record (#84). 404 for a name no agent ever had.
 */
async function agentNamed(deps: Deps, login: string) {
  const found = (
    await agentsByLogins(deps.directory, [login], "retired-too")
  ).get(login.toLowerCase());
  if (found === undefined) throw notFound();
  return found;
}

/**
 * `GET /users/:username`: a person's full user, an organization as the gateway answers it here
 * (its non-member view), or an owned agent by `owner/name`, retired too, with its tree (tree.ts:
 * `retired_at` and who retired it). A stranger reads an agent's public face, without its tree, as
 * anyone reads a person's: retired_at from the directory, and no tree. Calls: directory
 * accountByLogin, then auth getAccount (2); for an agent, the directory's agent by login, then auth
 * getAccount (the profile: the tree has none) and, for an account, getTree on the agent together,
 * then the directory batch of the tree's names (4).
 */
export async function getUser(deps: Deps, login: string) {
  if (login.includes("/")) {
    if (splitAgentLogin(login) === undefined) throw notFound();
    const agent = await agentNamed(deps, login);
    const ref = { accountId: agent.id };
    const user = (view: AccountView) =>
      fullUser(deps.origin, {
        id: agent.id,
        login: agent.login,
        type: "Bot",
        owner: { login: agent.owner, type: agent.ownerType },
        ...profileOf(view),
      });
    // A stranger (no account) reads its public face, as the web's profile shows it: who it is and
    // when it retired, from the directory (api's rest/strangers.ts leaves its owner out on the way).
    // Its tree is auth's for those signed in.
    if (deps.viewer === undefined)
      return {
        ...user(await getAccount(deps.auth, ref)),
        ...(agent.retiredAt === undefined
          ? {}
          : { retired_at: iso(agent.retiredAt) }),
      };
    const [view, tree] = await Promise.all([
      getAccount(deps.auth, ref),
      getTree(deps.auth, ref),
    ]);
    return { ...user(view), ...(await agentTree(deps, tree)) };
  }
  const a = await accountNamed(deps, login);
  const view = await getAccount(deps.auth, { accountId: a.id });
  if (a.type === "Organization")
    return orgShape(
      deps.origin,
      {
        id: a.id,
        login: a.login,
        name: view.name,
        description: view.bio,
        createdAt: view.createdAt,
      },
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
 * `GET /user`: the caller, as GitHub's authenticated user (gh's first call): a person, or an agent
 * (`owner/name`, type Bot) with its owner, as main answered it. 401 for no caller. Calls: auth's
 * GET / at the caller's own Account (1), then an agent's owner from the directory (1).
 */
export async function getViewer(deps: Deps) {
  const viewer = signedIn(deps);
  const view = await getAccount(deps.auth, { accountId: viewer.accountId });
  if (view.type === "Organization") throw notFound();
  let owner: AgentOwner | undefined;
  if (view.type === "Bot" && view.ownerId !== null) {
    const o = (await accountsByIds(deps.directory, [view.ownerId])).get(
      view.ownerId,
    );
    if (o === undefined) throw notFound();
    owner = { login: o.login, type: o.type };
  }
  return fullUser(deps.origin, {
    id: view.accountId,
    login: view.login,
    type: view.type,
    owner,
    ...profileOf(view),
  });
}

/**
 * `GET /users/:username/repos` (an org's too, as GitHub): the account's repositories the caller
 * reaches, by name. An owned agent owns none. Calls: directory accountByLogin, then Tenant
 * listRepos at the owner (2); for an agent, the directory's agent by login (1), retired too.
 */
export async function userRepos(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const { limit, skip } = spanOf(q);
  const after = keyOf(q, "name");
  if (login.includes("/")) {
    if (splitAgentLogin(login) === undefined) throw notFound();
    await agentNamed(deps, login);
    return emptyPage();
  }
  return tenantRepoPage(deps, await accountNamed(deps, login), after, {
    limit,
    skip,
  });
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
  const { limit, skip } = spanOf(q, MAX_MERGED_SKIP);
  const after = keyOf(q, "reads");
  if (deps.viewer === undefined) return emptyPage();
  const answer = await readRepos(deps.reads, {
    cursor: after ?? null,
    limit,
    skip,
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

/** The profile fields GitHub's PATCH /user takes that githost doesn't keep. */
const UNKEPT = [
  "email",
  "blog",
  "twitter_username",
  "company",
  "location",
  "hireable",
] as const;

/**
 * `PATCH /user {name?, bio?}`: the caller's own profile, at their Account object; auth decides.
 * Fields githost doesn't keep are refused, not dropped. Calls: auth's PATCH / (1), then the
 * caller's login (1).
 */
export async function updateViewer(deps: Deps, b: Body) {
  const viewer = signedIn(deps);
  if (isAgentId(viewer.accountId))
    throw invalid("an agent's profile is changed by its owner");
  for (const k of UNKEPT)
    if (b[k] !== undefined) throw invalid(k + " isn't kept by githost");
  const change = { name: text(b, "name"), bio: text(b, "bio") };
  const view = await updateProfile(
    deps.auth,
    { accountId: viewer.accountId },
    change,
  );
  const a = (await accountsByIds(deps.directory, [viewer.accountId])).get(
    viewer.accountId,
  );
  if (a === undefined) throw notFound();
  return fullUser(deps.origin, {
    id: a.id,
    login: a.login,
    type: "User",
    ...profileOf(view),
  });
}

/**
 * `PUT /users/:username/site_admin` (promote) and `DELETE` (demote), GitHub Enterprise's: at the
 * person's Account object, on the caller's seal; auth admits only a site administrator. Calls:
 * directory accountByLogin (1), auth's PUT /site-admin (1).
 */
export async function putSiteAdmin(
  deps: Deps,
  login: string,
  on: boolean,
): Promise<void> {
  signedIn(deps);
  const a = await accountNamed(deps, login);
  if (a.type !== "User")
    throw invalid("only a person can be a site administrator");
  await setSiteAdmin(deps.auth, { accountId: a.id }, { siteAdmin: on });
}
