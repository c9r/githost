// can(): the one authorization of every Repo route (program design/repo.md, "The edge"). It asks
// what the caller may do from the claims, the repository row and, for anyone but the owner and the
// owner's agents, the payer's Tenant (`GET /reach/role`, one subrequest). Refusal follows GitHub's
// split: a caller who can't read the repository gets not-found, exactly as for a missing one; a
// caller who can read but lacks the action gets forbidden, naming what it needs.
//
// What's ported as is from the gateway's auth/can.ts in the shell's next step: ref patterns, path
// limits and protection (ActionRule.ref), and an agent's grant. This module keeps their place in
// the signature (`CanParams`), so callers don't change when they arrive.
import { HttpError } from "../lib/http-error.ts";
import { ACTIONS, type Action, rank, type Role } from "./actions.ts";
import type * as Repo from "./repo.ts";

/** What an action is checked against beyond the repository: the ref it writes, the paths it touches. */
interface CanParams {
  readonly ref?: string | undefined;
  readonly paths?: readonly string[] | undefined;
}

/** Who the caller is, for the role: an account (with its owner for an agent), or no one. */
interface CanSubject {
  readonly accountId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
  readonly chain: readonly Repo.AccountId[];
}

/** What can() answers on success: the caller's role here and who it is. */
interface CanAnswer {
  readonly role: Role;
  readonly subject: CanSubject;
}

const notFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "Not Found",
  });
};

const forbidden = (action: Action, role: Role | null): never => {
  const rule = ACTIONS[action];
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: `${rule.does} needs the ${rule.min} role (you have ${role ?? "none"})`,
  });
};

function subjectOf(access: Repo.ContextAccess): CanSubject {
  const c = access.claims;
  if (c === undefined) return { accountId: null, ownerId: null, chain: [] };
  switch (c.kind) {
    case "user":
    case "agent":
    case "connector":
      return { accountId: c.id, ownerId: c.owner, chain: c.chain };
    case "service":
      return { accountId: c.for, ownerId: null, chain: [] };
    case "job":
    case "runner":
      return { accountId: null, ownerId: null, chain: [] };
  }
}

/** The token's limit on an action: every permission the action needs, at least at its level. */
function tokenAllows(access: Repo.ContextAccess, action: Action): boolean {
  const c = access.claims;
  const needs = ACTIONS[action].token;
  if (c === undefined) return true;
  if (c.kind === "job") {
    if (c.repoId !== access.context.entity.repoId) return false;
    return needs.every(([name, level]) => {
      const have = c.perms[name];
      return have === "write" || (have === "read" && level === "read");
    });
  }
  if (c.kind !== "user" && c.kind !== "agent" && c.kind !== "connector")
    return true;
  const token = c.token;
  if (token === null) return true;
  return needs.every(([name, level]) => {
    const have = token.scopes[name];
    return have === "write" || (have === "read" && level === "read");
  });
}

/** Whether the caller's token (or job) covers this repository at all: outside it, the repository isn't there. */
function tokenCovers(access: Repo.ContextAccess): boolean {
  const c = access.claims;
  const repoId = access.context.entity.repoId;
  if (c === undefined) return true;
  if (c.kind === "job") return c.repoId === repoId;
  if (c.kind !== "user" && c.kind !== "agent" && c.kind !== "connector")
    return true;
  return (
    c.token === null ||
    c.token.repos === "all" ||
    c.token.repos.includes(repoId)
  );
}

/** The role before the token's limit: owner, the owner's agents, the visibility, then the Tenant. */
async function roleOf(
  access: Repo.ContextAccess,
  subject: CanSubject,
): Promise<Role | null> {
  const repo = access.context.entity;
  const c = access.claims;
  if (c !== undefined && c.kind === "job")
    return c.repoId === repo.repoId ? "write" : null;
  const floor: Role | null =
    repo.visibility === "public" ||
    (repo.visibility === "internal" && subject.accountId !== null)
      ? "read"
      : null;
  if (subject.accountId === null) return floor;
  if (subject.accountId === repo.ownerId || subject.ownerId === repo.ownerId)
    return "admin";
  const answer = await access.context.ports.tenant.role(repo.tenantId, {
    repoId: repo.repoId,
    accountId: subject.accountId,
    chain: subject.chain,
    homeId: subject.ownerId,
  });
  return rank(answer.role) > rank(floor) ? answer.role : floor;
}

/**
 * Whether the caller may do `action` here: its role and who it is, or an HttpError (not-found or
 * forbidden). 0 subrequests for the owner, its agents and public reads; 1 otherwise. A route that
 * writes calls it before its transaction, and the transaction re-reads the row it writes
 * (re-validate after await, ARCHITECTURE.md).
 */
async function can(
  access: Repo.ContextAccess,
  action: Action,
  _params: CanParams = {},
): Promise<CanAnswer> {
  if (access.context.entity.state !== "live") return notFound();
  const subject = subjectOf(access);
  const role = await roleOf(access, subject);
  if (role === null || !tokenCovers(access)) return notFound();
  if (rank(role) < rank(ACTIONS[action].min) || !tokenAllows(access, action))
    return forbidden(action, role);
  return { role, subject };
}

export type { CanParams as Params, CanSubject as Subject, CanAnswer as Answer };
export { can, subjectOf };
