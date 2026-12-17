// GitHub's user status (UserStatus, `User.status`, `changeUserStatus`) is githost's status: an
// account's newest status is its user status, for agents and people alike, and changeUserStatus says
// one through the same store as the `status` tool and POST /user/statuses (docs/api/graphql.md).
//
// Who reads it is who reads the status: whoever answers for the account, whatever it says; anyone
// else, one that names an issue, where they read that issue (the repository's copy, said/).
//
// Calls, each on the caller's seal:
// - `User.status` (source userStatus): an agent's home from the directory (1, none for a person), its
//   Tenant's GET /user-status (1), and the repository's copy for a caller who doesn't answer for it
//   (1): at most 3.
// - `changeUserStatus` (source changeUserStatus): the repository the words name, as the caller reads
//   it (1, when they name one), the home's PUT /user-status (1), and the copy kept there (1, when it
//   names one); or the home's DELETE /user-status alone, to clear it: at most 3.
import {
  accountsByIds,
  agentsByLogins,
  type DirectoryAgent,
} from "@githost/directory/read";
import type { AccountType } from "@githost/github-shapes/users";
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { readable } from "@githost/repo/reads";
import * as SaidClient from "@githost/repo/said-client";
import * as TenantClient from "@githost/repo/tenant";
import type { Deps } from "@githost/rest/deps";
import { GqlFail } from "./graphql-data.ts";

const { Status } = TenantClient;

type UserVal = TenantClient.Status.UserVal;

/** The account a user status is of, as the field that reached it names it. */
interface StatusAccount {
  readonly id: number;
  readonly login: string;
  readonly type: AccountType;
}

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** A UserStatus: the status's words as GitHub's `message`, with GitHub's own parts beside them. */
class UserStatusNode {
  readonly __typename = "UserStatus";
  private readonly v: UserVal;
  private readonly owner: StatusAccount;
  private readonly home: number;
  private readonly userOf: (a: StatusAccount) => unknown;
  private readonly deps: Deps;
  constructor(
    deps: Deps,
    v: UserVal,
    owner: StatusAccount,
    home: number,
    userOf: (a: StatusAccount) => unknown,
  ) {
    this.deps = deps;
    this.v = v;
    this.owner = owner;
    this.home = home;
    this.userOf = userOf;
  }
  /** Its home and the status's id there: a status's id is unique only among one owner's. */
  id(): string {
    return btoa(
      "UserStatus:" + String(this.home) + ":" + String(this.v.status.id),
    );
  }
  createdAt(): string {
    return new Date(this.v.status.at).toISOString();
  }
  /** A status never changes: a new one is a new status. */
  updatedAt(): string {
    return this.createdAt();
  }
  message(): string | null {
    return this.v.status.text === "" ? null : this.v.status.text;
  }
  emoji(): string | null {
    return this.v.emoji;
  }
  /** As it's written: githost keeps no table of GitHub's emoji shortcodes. */
  emojiHTML(): string | null {
    return this.v.emoji === null
      ? null
      : "<div>" + escapeHtml(this.v.emoji) + "</div>";
  }
  expiresAt(): string | null {
    return this.v.expiresAt === null
      ? null
      : new Date(this.v.expiresAt).toISOString();
  }
  indicatesLimitedAvailability(): boolean {
    return this.v.limited;
  }
  user(): unknown {
    return this.userOf(this.owner);
  }
  /**
   * The organization whose members and agents read it (when it names no issue): the one it was said
   * for, or an organization's agent's own, for a status its `status` tool said. Null when it's public,
   * or a person's agent's. The directory names it (1).
   */
  async organization(): Promise<unknown> {
    const { scope } = this.v.status;
    const id =
      scope.kind === "org"
        ? scope.orgId
        : scope.kind === "home" && this.home !== this.owner.id
          ? this.home
          : undefined;
    if (id === undefined) return null;
    const a = (await accountsByIds(this.deps.directory, [id])).get(id);
    return a === undefined || a.type !== "Organization"
      ? null
      : this.userOf({ id: a.id, login: a.login, type: a.type });
  }
}

/** A live agent by its `owner/name`: the directory (1). Memoized per request. */
const agentReads = new WeakMap<
  Deps,
  Map<string, Promise<DirectoryAgent | undefined>>
>();
function agentNamed(
  deps: Deps,
  login: string,
): Promise<DirectoryAgent | undefined> {
  const reads = agentReads.get(deps) ?? new Map();
  agentReads.set(deps, reads);
  const key = login.toLowerCase();
  const had = reads.get(key);
  if (had !== undefined) return had;
  const read = agentsByLogins(deps.directory, [login]).then((m) => m.get(key));
  reads.set(key, read);
  return read;
}

/**
 * Where an account's statuses are kept: an agent's owner's Tenant (the directory, 1, none when
 * Query.user read it), a person's own. Undefined for an organization, which has none, or an agent
 * the directory doesn't know.
 */
async function homeOf(
  deps: Deps,
  a: StatusAccount,
): Promise<number | undefined> {
  if (a.type === "Organization") return undefined;
  if (a.type !== "Bot") return a.id;
  return (await agentNamed(deps, a.login))?.ownerId;
}

/**
 * `User.status`: the account's user status as the caller reads it, or null. A CI job's token reads
 * none: it isn't anyone, and a status is read by who answers for an account or reads what it names.
 */
async function userStatus(
  deps: Deps,
  viewer: Principal | null,
  a: StatusAccount,
  userOf: (a: StatusAccount) => unknown,
): Promise<UserStatusNode | null> {
  if (viewer === null) return null;
  const home = await homeOf(deps, a);
  if (home === undefined) return null;
  const { now, judge } = await TenantClient.userStatus(
    deps.tenant,
    { tenantId: home },
    a.id,
  );
  if (now === null) return null;
  if (judge !== null && !(await seesHere(deps, home, now, judge))) return null;
  return new UserStatusNode(deps, now, a, home, userOf);
}

/**
 * What the home Tenant left to judge (Status.Seen), in one call on the caller's seal: an issue in
 * another owner's repository is seen where the caller reads the status's copy there (said/, which
 * takes issues:read); an organization's status, where the caller is inside it.
 */
async function seesHere(
  deps: Deps,
  home: number,
  now: UserVal,
  judge: Exclude<TenantClient.Status.Seen, boolean>,
): Promise<boolean> {
  try {
    if (judge.kind === "org")
      return (
        (await TenantClient.standing(deps.tenant, { tenantId: judge.orgId }))
          .standing !== "outside"
      );
    await SaidClient.get(deps.collab, judge.repoId, {
      homeId: home,
      statusId: now.status.id,
    });
    return true;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 401 || error.status === 403 || error.status === 404)
    )
      return false;
    throw error;
  }
}

/** changeUserStatus's input, as graphql-js coerced it. */
interface ChangeUserStatusInput {
  readonly clientMutationId?: string | null;
  readonly message?: string | null;
  readonly emoji?: string | null;
  readonly expiresAt?: string | null;
  readonly limitedAvailability?: boolean | null;
  readonly organizationId?: string | null;
}

/**
 * The first issue the words name, `owner/name#12` or an issue file, its repository found as the
 * caller reads it (1, only when they name one), or null; a `#12` alone names no repository here.
 */
async function issueIn(
  deps: Deps,
  text: string,
): Promise<TenantClient.Status.Issue | null> {
  const named = Status.namedIn(text);
  if (named === undefined || named.repo === null) return null;
  const name = named.repo;
  const slash = name.indexOf("/");
  const { found } = await readable(deps.reads, {
    names: [{ owner: name.slice(0, slash), name: name.slice(slash + 1) }],
  });
  const repo = found[0]?.repo;
  if (repo === undefined) return null;
  return "path" in named
    ? { repo: name, path: named.path, repoId: repo.repoId }
    : { repo: name, number: named.number, repoId: repo.repoId };
}

const unprocessable = (message: string): GqlFail =>
  new GqlFail("UNPROCESSABLE", message);

/** An Organization's node id (GitHub's `O_<id>`, in base64) as its account id; null for none. */
function orgIdOf(given: string | null | undefined): number | null {
  if (given === null || given === undefined) return null;
  let decoded: string | undefined;
  try {
    decoded = atob(given.padEnd(Math.ceil(given.length / 4) * 4, "="));
  } catch {
    decoded = undefined;
  }
  const n = /^O_(\d{1,15})$/.exec(decoded ?? "")?.[1];
  if (n === undefined)
    throw new GqlFail(
      "NOT_FOUND",
      "Could not resolve to an Organization with the id of '" + given + "'.",
    );
  return Number(n);
}

/** When it stops: an ISO 8601 time to come, or null. */
function expiryOf(
  given: string | null | undefined,
  now: number,
): number | null {
  if (given === null || given === undefined) return null;
  const at = Date.parse(given);
  if (!Number.isFinite(at))
    throw unprocessable("expiresAt is a time, as ISO 8601: '" + given + "'");
  if (at <= now) throw unprocessable("expiresAt must be in the future");
  return at;
}

/**
 * `changeUserStatus`: the caller says what it's on, a status like any its `status` tool says. With no
 * message and no emoji, it clears its user status, and `status` is null.
 */
async function changeUserStatus(
  deps: Deps,
  viewer: Principal | null,
  input: ChangeUserStatusInput,
  userOf: (a: StatusAccount) => unknown,
): Promise<{
  readonly clientMutationId: string | null;
  readonly status: UserStatusNode | null;
}> {
  const clientMutationId = input.clientMutationId ?? null;
  if (viewer === null || viewer.kind === "connector")
    throw new GqlFail(
      "FORBIDDEN",
      "A user status is a person's or an agent's: sign in as one",
    );
  const orgId = orgIdOf(input.organizationId);
  const home = viewer.kind === "agent" ? viewer.owner : viewer.id;
  if (home === null) throw new GqlFail("FORBIDDEN", "This agent has no owner");
  const ref = { tenantId: home };
  const message = (input.message ?? "").trim();
  const emoji = (input.emoji ?? "").trim();
  try {
    if (message === "" && emoji === "") {
      await TenantClient.clearUserStatus(deps.tenant, ref);
      return { clientMutationId, status: null };
    }
    const expiresAt = expiryOf(input.expiresAt, Date.now());
    const v = await TenantClient.changeUserStatus(deps.tenant, ref, {
      text: message,
      issue: message === "" ? null : await issueIn(deps, message),
      orgId,
      emoji: emoji === "" ? null : emoji,
      expiresAt,
      limited: input.limitedAvailability === true,
    });
    await SaidClient.share(
      deps.collab,
      home,
      v.status,
      viewer.kind === "agent" && viewer.chain.length > 1 ? "agent" : "person",
    );
    const account: StatusAccount = {
      id: viewer.id,
      login: viewer.login,
      type: viewer.kind === "agent" ? "Bot" : "User",
    };
    return {
      clientMutationId,
      status: new UserStatusNode(deps, v, account, home, userOf),
    };
  } catch (error) {
    if (error instanceof GqlFail) throw error;
    if (error instanceof HttpError && error.status >= 400 && error.status < 500)
      throw error.status === 403
        ? new GqlFail("FORBIDDEN", error.message)
        : error.status === 404 || error.status === 401
          ? new GqlFail("NOT_FOUND", error.message)
          : unprocessable(error.message);
    throw error;
  }
}

export type { ChangeUserStatusInput, StatusAccount };
export { UserStatusNode, agentNamed, changeUserStatus, userStatus };
