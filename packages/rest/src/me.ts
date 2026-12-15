// `GET /api/me`: who the caller is, in main's shape (docs/api/auth.md), with the commit identity an
// agent sets before anything else (`jq .git.name`, `.git.email`). GitHub's GET /user stays in
// users.ts; this is githost's own read, and names an agent's owner, creator and chain by id.
import { whoAmI } from "@githost/auth/account-client";
import { getTree } from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { accountsByIds, isAgentId } from "@githost/directory/read";
import { gitIdentity, type GitIdentity } from "@githost/github-shapes/people";
import type { Deps } from "./deps.ts";
import { signedIn } from "./names.ts";

/** Each function's subrequests at most. */
export const BOUNDS = {
  viewerMe: 3,
} as const;

/** An account an agent answers to, by id: a name may one day be reused. */
export interface Named {
  readonly login: string;
  readonly id: number;
  readonly type: string;
}

export interface Me {
  readonly name: string;
  readonly login: string;
  readonly id: number;
  readonly type: string;
  readonly kind: "agent" | "user" | "admin";
  readonly admin: boolean;
  readonly owner?: Named | null | undefined;
  readonly creator?:
    | { readonly login: string; readonly id: number }
    | null
    | undefined;
  readonly chain?: readonly Named[] | undefined;
  /** An agent's current session, by id. */
  readonly session?: string | undefined;
  readonly git: GitIdentity;
}

/**
 * The caller as main's GET /api/me answered. Calls: auth's GET /whoami at the caller's own Account
 * (1); for an agent, its GET /tree with it (1) and one directory batch of the names (1).
 */
export async function viewerMe(deps: Deps): Promise<Me> {
  const viewer = signedIn(deps);
  const ref = { accountId: viewer.accountId };
  const agent = isAgentId(viewer.accountId);
  const [me, tree] = await Promise.all([
    whoAmI(deps.auth, ref),
    agent ? getTree(deps.auth, ref) : Promise.resolve(undefined),
  ]);
  const { account, session } = me;
  const base = {
    name: account.login,
    login: account.login,
    id: account.accountId,
    type: account.type,
    kind:
      account.type === "Bot"
        ? ("agent" as const)
        : account.siteAdmin
          ? ("admin" as const)
          : ("user" as const),
    admin: account.siteAdmin,
    ...(session === null ? {} : { session: session.id }),
    git: gitIdentity(account.login, account.accountId, deps.origin),
  };
  if (tree === undefined) return base;
  return { ...base, ...(await answersTo(deps, account.ownerId, tree)) };
}

/** An agent's owner, creator and chain, named in one directory batch. */
async function answersTo(
  deps: Deps,
  ownerId: number | null,
  tree: Agents.Tree,
) {
  const ids = [
    ...(ownerId === null ? [] : [ownerId]),
    ...(tree.creatorId === null ? [] : [tree.creatorId]),
    ...tree.chain,
  ];
  const rows = await accountsByIds(deps.directory, ids);
  const named = (id: number): Named | null => {
    const r = rows.get(id);
    return r === undefined ? null : { login: r.login, id, type: r.type };
  };
  const creator = tree.creatorId === null ? null : named(tree.creatorId);
  return {
    owner: ownerId === null ? null : named(ownerId),
    creator: creator === null ? null : { login: creator.login, id: creator.id },
    chain: tree.chain.flatMap((id) => {
      const n = named(id);
      return n === null ? [] : [n];
    }),
  };
}
