// A backup carries the agent tree, and a restore rebuilds it no wider than it was (V2; docs/selfhost/backup.md
// "Restore a whole instance"). The export names an agent's creator by login and its grant's
// repositories by owner/name (ids are each instance's own). The restore makes each agent with its
// creator and chain, and with no access at all wherever it can't be sure: a creator that doesn't
// resolve, a grant whose repositories aren't back yet (set later, PUT /api/admin/accounts/:name/grant),
// or an org's agent from a backup that couldn't say who made it.
import type { AgentGrant, ChainLink } from "../auth/can";
import { accountStub, type Env } from "../env";
import { accountsForWrite } from "../registry-client";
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
    a.grant && a.grant.repositories !== "all"
      ? await repoNames(env, a.grant.repositories)
      : new Map<number, string>();
  return {
    creator: a.creator?.login ?? null,
    grant: grantJson(a.grant ?? null, names),
  };
}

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
  ownerAccount: { id: number; login: string; type: string } | null,
): Promise<{
  creator: { id: number; login: string } | null;
  chain: ChainLink[];
  grant: AgentGrant | null;
  report: {
    creator: "ok" | "none" | "unresolved";
    grant: "none" | "pending" | "empty";
  };
}> {
  const r = (v && typeof v === "object" ? v : {}) as {
    creator?: unknown;
    grant?: unknown;
  };
  const personOwner = ownerAccount?.type === "User" ? ownerAccount : null;
  const fallback: ChainLink[] = personOwner
    ? [{ id: personOwner.id, login: personOwner.login, type: "User" }]
    : [];
  const fallbackCreator = personOwner
    ? { id: personOwner.id, login: personOwner.login }
    : null;
  let creator: { id: number; login: string } | null = null;
  let chain: ChainLink[] = [];
  let resolved: "ok" | "none" | "unresolved" = "none";
  if (typeof r.creator === "string" && r.creator) {
    const [c] = await accountsForWrite(env, [r.creator]);
    const sameOwner =
      c?.type === "Bot" &&
      (c.owner ?? "").toLowerCase() === owner.toLowerCase();
    const okPerson =
      c?.type === "User" &&
      (c.login.toLowerCase() === owner.toLowerCase() ||
        ownerAccount?.type === "Organization");
    if (c && (okPerson || sameOwner)) {
      const up =
        c.type === "Bot"
          ? ((await accountStub(env, c.login).profile())?.chain ?? null)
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
      : r.grant
        ? "pending"
        : "none";
  return {
    creator,
    chain,
    grant: grant === "none" ? null : EMPTY_GRANT,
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
  if (missing) return `grant.repositories: no repository ${missing}`;
  const grant: AgentGrant = {
    permissions: input.permissions,
    repositories:
      input.repositories === "all"
        ? "all"
        : input.repositories.map((n) => ids.get(n)!),
    refs: input.refs,
    expiresAt: input.expiresAt,
  };
  return {
    grant,
    names: new Map([...ids].map(([n, id]) => [id, n] as [number, string])),
  };
}
