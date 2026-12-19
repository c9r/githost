// Who did something, as GitHub's JSON names them. Repo's values carry account ids only (a
// Repo.Actor: the account, and an agent's owner); a front resolves every id a response holds
// with one bulk directory read and hands the shapes a lookup over the result. A missing id is
// the front's bug: the lookup decides what to do about it, the shapes never invent an account.
import { appNodeId, appSlug } from "./ids.ts";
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
  /** The program a person did it through, their token's name then (githost#112). */
  readonly via?: string | undefined;
  /** Its app id, the token's own random one (lib's viaAppOf); with `via`. */
  readonly viaApp?: number | undefined;
}

/**
 * GitHub's `performed_via_github_app`, beside `user`: the program a person did it through, as GitHub
 * names an app acting for a user ("mona via agent-programs", githost#112). githost's program is the
 * person's personal token, named for it: its `id` is the token's own random one (so its `node_id`
 * too), its slug finds it again (GET /apps/{slug}), its name is the token's then, and its owner is the person it acts for, the author,
 * never whoever made the token. It grants nothing and says nothing of the token's grant, so
 * `permissions` and `events` are empty. null for what they did themselves, and for an agent's.
 */
export function performedVia(s: Shaping, a: ActorFacts) {
  if (a.via === undefined || a.viaApp === undefined) return null;
  return appShape(
    s.origin,
    { id: a.viaApp, name: a.via, ownerId: a.accountId },
    s.people(a.accountId),
  );
}

/** A person's named token as GitHub's app: its app id, its name, and the person it acts for. */
export interface AppFacts {
  readonly id: number;
  readonly name: string;
  readonly ownerId: number;
}

/**
 * GitHub's app object, as performed_via_github_app carries it and GET /apps/{slug} answers it: the
 * slug finds it again (ids.ts appSlug), and the owner is the person, `owner` their account.
 */
export function appShape(origin: string, app: AppFacts, owner: Account) {
  return {
    id: app.id,
    node_id: appNodeId(app.id),
    slug: appSlug(app.name, app.ownerId, app.id),
    name: app.name,
    owner: simpleUser(origin, owner),
    permissions: {},
    events: [],
  };
}

/** Issues.ReachMark: an agent a comment or review asked to look now. */
export interface ReachFacts {
  readonly accountId: number;
  readonly act: "now";
}

/** Ours: the agents a comment or review asked to look now, left out when it asked none. */
export const reachShape = (
  s: Shaping,
  marks: readonly ReachFacts[] | undefined,
) =>
  marks === undefined || marks.length === 0
    ? {}
    : {
        reach: marks.map((m) => ({
          agent: s.people(m.accountId).login,
          act: m.act,
        })),
      };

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
