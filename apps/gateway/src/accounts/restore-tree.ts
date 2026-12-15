// A backup carries the agent tree, and a restore rebuilds it no wider than it was (V2; docs/selfhost/backup.md
// "Restore a whole instance"). The export names an agent's creator by login and its grant's
// repositories by owner/name (ids are each instance's own). The restore makes each agent with its
// creator and chain, and with no access at all wherever it can't be sure: a creator that doesn't
// resolve, a grant whose repositories aren't back yet (set later, PUT /api/admin/accounts/:name/grant),
// or an org's agent from a backup that couldn't say who made it.
import type { AgentGrant, ChainLink } from "../auth/can";
import { type Env, accountStub } from "../env";
import { accountsForWrite } from "../directory/accounts-d1";
import type { AccountInfo } from "./account";
import { MAX_CHAIN } from "./account";
import { grantJson, parseGrant, repoIds, repoNames } from "./grant";

/** No access anywhere: what a restore gives an agent it can't be sure of. */
export const EMPTY_GRANT: AgentGrant = {
  permissions: {},
  repositories: [],
  expiresAt: null,
};

/** For the accounts export: an agent's creator (login) and grant (repositories by name). ≤ 1 D1 query. */
export async function agentTreeExport(env: object, a: AccountInfo) {
  const names =
    a.grant !== null && a.grant.repositories !== "all"
      ? await repoNames(env, a.grant.repositories)
      : new Map<number, string>();
  return {
    creator: a.creator?.login ?? null,
    grant: grantJson(a.grant ?? null, names),
  };
}

/**
 * Whether the backup gives a grant: only null or absent says none. A backup's own are objects,
 * null or "empty"; anything else (false, 0, "", a malformed value) is a grant to come, so the agent
 * has no access until an administrator sets it: unreadable outside input never widens to "all".
 */
const grantGiven = (g: unknown): boolean => g !== undefined && g !== null;

/**
 * `restore`: {creator: login | null, grant: object | null | "empty"} from the backup. The creator
 * must be here and be the owner, an agent of the same owner, or (an org's agent) a person; its chain
 * follows the creator's. Returns what to make the agent with, and a report for the restore's list.
 * Calls: the directory (1), and the creator's Account when the creator is an agent (1).
 */
export async function restoreTree(
  env: Env,
  v: unknown,
  owner: string,
  ownerAccount: { id: number; login: string; type: string } | undefined,
): Promise<{
  creator: { id: number; login: string } | undefined;
  chain: ChainLink[];
  grant: AgentGrant | undefined;
  report: {
    creator: "ok" | "none" | "unresolved";
    grant: "none" | "pending" | "empty";
  };
}> {
  const r = (typeof v === "object" && v !== null ? v : {}) as {
    creator?: unknown;
    grant?: unknown;
  };
  const personOwner = ownerAccount?.type === "User" ? ownerAccount : undefined;
  const fallback: ChainLink[] =
    personOwner !== undefined
      ? [{ id: personOwner.id, login: personOwner.login, type: "User" }]
      : [];
  const fallbackCreator =
    personOwner !== undefined
      ? { id: personOwner.id, login: personOwner.login }
      : undefined;
  let creator: { id: number; login: string } | undefined;
  let chain: ChainLink[] = [];
  let resolved: "ok" | "none" | "unresolved" = "none";
  if (typeof r.creator === "string" && r.creator !== "") {
    const [c] = await accountsForWrite(env, [r.creator]);
    const sameOwner =
      c?.type === "Bot" &&
      (c.owner ?? "").toLowerCase() === owner.toLowerCase();
    const okPerson =
      c?.type === "User" &&
      (c.login.toLowerCase() === owner.toLowerCase() ||
        ownerAccount?.type === "Organization");
    if (c !== undefined && (okPerson || sameOwner)) {
      const up =
        c.type === "Bot"
          ? ((await accountStub(env, c).profile())?.chain ?? null)
          : [];
      if (up !== null && up.length < MAX_CHAIN) {
        creator = { id: c.id, login: c.login };
        chain = [
          { id: c.id, login: c.login, type: c.type === "Bot" ? "Bot" : "User" },
          ...up,
        ];
        resolved = "ok";
      } else resolved = "unresolved";
    } else resolved = "unresolved";
  }
  if (resolved !== "ok") {
    creator = fallbackCreator;
    chain = fallback;
  }
  // Unsure of the creator, or a grant to come, or told to: no access until an administrator sets it.
  const grant: "none" | "pending" | "empty" =
    r.grant === "empty" || resolved === "unresolved"
      ? "empty"
      : grantGiven(r.grant)
        ? "pending"
        : "none";
  return {
    creator,
    chain,
    grant: grant === "none" ? undefined : EMPTY_GRANT,
    report: { creator: resolved, grant },
  };
}

/** A grant in the API's shape (repositories by owner/name) with ids from here; null for none; a reason when it can't be. 1 D1 query. */
export async function resolveGrant(
  env: object,
  v: unknown,
): Promise<{ grant: AgentGrant; names: Map<number, string> } | null | string> {
  if (v === null) return null;
  const input = parseGrant(v);
  if (typeof input === "string") return input;
  const ids =
    input.repositories === "all"
      ? new Map<string, number>()
      : await repoIds(env, input.repositories);
  const missing =
    input.repositories === "all"
      ? undefined
      : input.repositories.find((n) => !ids.has(n));
  if (missing !== undefined)
    return `grant.repositories: no repository ${missing}`;
  const grant: AgentGrant = {
    permissions: input.permissions,
    repositories:
      input.repositories === "all"
        ? "all"
        : input.repositories.map((n) => ids.get(n)!),
    refs: input.refs,
    paths: input.paths,
    expiresAt: input.expiresAt,
  };
  return {
    grant,
    names: new Map([...ids].map(([n, id]) => [id, n] as [number, string])),
  };
}
