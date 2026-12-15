// Who did something, as GitHub's JSON names them. Repo's values carry account ids only (a
// Repo.Actor: the account, and an agent's owner); a front resolves every id a response holds
// with one bulk directory read and hands the shapes a lookup over the result. A missing id is
// the front's bug: the lookup decides what to do about it, the shapes never invent an account.
import { repoHtmlUrl } from "./repos.ts";
import { simpleUser, type Account } from "./users.ts";

/** A repository by its id and its names, as node ids and URLs need it. */
export interface RepoNaming {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

/** What every repository-scoped shape needs besides Repo's value. */
export interface Shaping {
  readonly origin: string;
  readonly repo: RepoNaming;
  /** The account an id names, from the front's one bulk directory read. */
  readonly people: (id: number) => Account;
}

/** Repo.Actor: the account, and for an agent, the account it acted for. */
export interface ActorFacts {
  readonly accountId: number;
  readonly ownerId: number | null;
}

/** The repository's REST URL, `<origin>/api/v3/repos/<owner>/<name>`. */
export const repoApiUrl = (origin: string, r: RepoNaming): string =>
  `${origin}/api/v3/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}`;

/** The repository's web page. */
export const repoPageUrl = (origin: string, r: RepoNaming): string =>
  repoHtmlUrl(origin, r.owner, r.name);

/** An account id as GitHub's simple user. */
export const person = (s: Shaping, id: number) =>
  simpleUser(s.origin, s.people(id));

/**
 * An actor as GitHub's simple user. An agent's `agent_owner` is the owner it acted for (the
 * actor's `ownerId`), as kept when it acted, else as the directory has it now.
 */
export function actor(s: Shaping, a: ActorFacts) {
  const account = s.people(a.accountId);
  if (account.type !== "Bot" || a.ownerId === null)
    return simpleUser(s.origin, account);
  const owner = s.people(a.ownerId);
  return simpleUser(s.origin, {
    ...account,
    owner: { login: owner.login, type: owner.type },
  });
}

// Commit authors and committers as accounts (GitHub's `author` / `committer` beside
// `commit.author`): a commit's email names an account when it's a noreply address of this host,
// `<id>+<login>@noreply.<host>` (what githost writes; the id must be the account's),
// `<login>@noreply.<host>`, GitHub's `users.noreply.<host>` forms of both, or the older
// `<login>@githost`. Display only: anyone can write any email into a commit, so never use this
// for access.

const NOREPLY = /^(?:(\d+)\+)?([^@+\s]+)@(?:users\.)?noreply\.(.+)$/;
const OWN = /^([^@+\s]+)@githost$/;

/** What an email names: a login, and the account id when the address carries one. */
export interface EmailNaming {
  readonly login: string;
  readonly id: number | undefined;
}

/** The login (and id, if the address carries one) an email names on this host, or undefined. */
export function emailLogin(
  email: string,
  origin: string,
): EmailNaming | undefined {
  const e = email.trim().toLowerCase();
  const m = NOREPLY.exec(e);
  if (m !== null) {
    // The id's group is optional; the pattern needs at least one digit when it's there.
    const [, id, login, host] = m;
    if (login === undefined || host === undefined) return undefined;
    const u = new URL(origin);
    return host === u.host.toLowerCase() || host === u.hostname.toLowerCase()
      ? { login, id: id === undefined ? undefined : Number(id) }
      : undefined;
  }
  const own = OWN.exec(e)?.[1];
  return own !== undefined && own !== "githost"
    ? { login: own, id: undefined }
    : undefined;
}

/**
 * A commit email's account as GitHub's simple user, or null: null for an email that names no
 * account here, an account the lookup doesn't know (by lowercase login), an organization, or an
 * address whose id isn't the account's.
 */
export function commitPerson(
  origin: string,
  email: string,
  byLogin: (login: string) => Account | undefined,
) {
  const named = emailLogin(email, origin);
  if (named === undefined) return null;
  const a = byLogin(named.login);
  if (
    a === undefined ||
    a.type === "Organization" ||
    (named.id !== undefined && named.id !== a.id)
  )
    return null;
  return simpleUser(origin, a);
}

/** An account's commit identity: what githost writes for it and reads back as it (EmailNaming above). */
export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * The identity githost writes for an account under `origin`'s host: the login, and
 * `<id>+<login>@noreply.<host>` with a scoped agent's `/` as `.` (GitHub's form without its
 * `users.`: an agent isn't a user). A malformed origin gives `localhost`, as the gateway did.
 */
export function gitIdentity(
  login: string,
  id: number,
  origin: string,
): GitIdentity {
  let host = "localhost";
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    // A malformed origin leaves the local host.
  }
  return {
    name: login,
    email: String(id) + "+" + login.replace(/\//g, ".") + "@noreply." + host,
  };
}
