// Name resolution the areas share: a login to its directory account (or rest's own 404), a
// readable repository by name, the names a page's ids need in one batch, an account as the shapes
// name it, and a repository's clone URL. Also rest's own refusals.

import {
  JOB_ID,
  MAX_LOOKUP,
  accountByLogin,
  accountsByIdsQuery,
  agentsByIdsQuery,
  batch,
  isAgentId,
  repoAndLogins,
  repoByName,
  reposByIdsQuery,
  type DirectoryAccount,
  type DirectoryRepo,
  type WriteNames,
} from "@githost/directory/read";
import { JOB_USER, type Account } from "@githost/github-shapes/users";
import { candidates, loginsIn } from "./bodies.ts";
import { HttpError } from "@githost/lib/http-error";
import { invalid } from "./body.ts";
import type { Deps, Viewer } from "./deps.ts";

/** rest's own 404, with the error contract's type (design/api.md), as a Domain would answer it. */
export const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const unauthenticated = (): HttpError =>
  new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "Requires authentication",
  });

/** GitHub's 403 for a workflow's GITHUB_TOKEN where an account is needed. */
export const jobRefused = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message: "Resource not accessible by integration",
  });

/**
 * The account asking, or 401 `unauthenticated` for an anonymous caller (GitHub's "Requires
 * authentication"). 403 for a CI job's token: it's no account, so it has none of an account's own
 * things and takes no part that needs one.
 */
export function signedIn(deps: Deps): Viewer {
  if (deps.viewer !== undefined) return deps.viewer;
  throw signInRefusal(deps);
}

/** What signedIn refuses a caller that is no account with. */
export const signInRefusal = (deps: Deps): HttpError =>
  deps.job === true ? jobRefused() : unauthenticated();

/**
 * 401 for an anonymous caller, for a write to one repository, whose Repo decides who may: an
 * account, or a CI job's token within its workflow's `permissions`.
 */
export function credentialed(deps: Deps): void {
  if (deps.viewer === undefined && deps.job !== true) throw unauthenticated();
}

/**
 * A repository by `owner/name` (an old name too) that the caller reads, for what is the caller's own
 * about it (its notifications, its subscription): the directory's row, once the Repo has answered,
 * so its not-found covers one the caller can't read and rest never decides visibility. 403 where
 * the caller's token or grant leaves it out and it's only read as a visitor's. 2 calls.
 */
export async function readableRepo(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  const view = await deps.repo.get({ repoId: d.id });
  if (view.visitor === true)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "This token or grant doesn't include this repository",
    });
  return d;
}

/** The names a page's ids resolve to; an id the directory hasn't (a deletion in flight) is absent. */
export interface Names {
  readonly repos: ReadonlyMap<number, DirectoryRepo>;
  /** People and orgs, and owned agents as Bots named `owner/name` with their owner. */
  readonly accounts: ReadonlyMap<number, Account>;
  /** Of the agents named, the retired ones: history still names them. */
  readonly retired: ReadonlySet<number>;
}

/** `xs` in lists of at most MAX_LOOKUP, as each directory lookup takes them. */
function chunks<T>(xs: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += MAX_LOOKUP)
    out.push(xs.slice(i, i + MAX_LOOKUP));
  return out;
}

/**
 * Repositories, accounts and owned agents by id, as one directory batch: 1 call, or 0 when
 * there's nothing to name. Each kind goes in chunks of MAX_LOOKUP within the batch, so a page's
 * names never cost more. An agent comes back as a Bot, `owner/name`, with its owner.
 */
export async function namesOf(
  deps: Pick<Deps, "directory">,
  repoIds: readonly number[],
  accountIds: readonly number[],
): Promise<Names> {
  const repoSet = [...new Set(repoIds)];
  const asked = new Set(accountIds);
  const accounts = new Map<number, Account>(
    asked.delete(JOB_ID) ? [[JOB_ID, JOB_USER]] : [],
  );
  const accountSet = [...asked];
  if (repoSet.length === 0 && accountSet.length === 0)
    return { repos: new Map(), accounts, retired: new Set() };
  const rows = await batch(deps.directory, [
    ...chunks(repoSet).map(reposByIdsQuery),
    ...chunks(accountSet.filter((id) => !isAgentId(id))).map(
      accountsByIdsQuery,
    ),
    ...chunks(accountSet.filter(isAgentId)).map(agentsByIdsQuery),
  ]);
  const repos = new Map<number, DirectoryRepo>();
  const retired = new Set<number>();
  // The kinds share one batch of chunks, so each row tells its kind by its columns: only
  // accounts have a login, and of the others only repositories their owner's login version.
  for (const r of rows.flat()) {
    if ("login" in r)
      accounts.set(r.id, { id: r.id, login: r.login, type: r.type });
    else if ("login_v" in r)
      repos.set(r.id, {
        id: r.id,
        ownerId: r.owner_id,
        owner: r.owner,
        ownerType: r.owner_type,
        name: r.name,
        createdAt: r.created_at,
        ownerLoginV: r.login_v,
        redirected: false,
      });
    else {
      accounts.set(r.id, {
        id: r.id,
        login: r.owner + "/" + r.name,
        type: "Bot",
        owner: { login: r.owner, type: r.owner_type },
      });
      if (r.retired_at !== null) retired.add(r.id);
    }
  }
  return { repos, accounts, retired };
}

/** The directory account a login names (an old login follows its rename), or 404. 1 call. */
export async function accountNamed(
  deps: Deps,
  login: string,
): Promise<DirectoryAccount> {
  const a = await accountByLogin(deps.directory, login);
  if (a === undefined) throw notFound();
  return a;
}

/** The organization a login names, or 404 (a person's login too). 1 call. */
export async function orgNamed(
  deps: Deps,
  login: string,
): Promise<DirectoryAccount> {
  const a = await accountNamed(deps, login);
  if (a.type !== "Organization") throw notFound();
  return a;
}

/** A directory account as the shapes take it. */
export const shapeAccount = (a: DirectoryAccount): Account => ({
  id: a.id,
  login: a.login,
  type: a.type,
});

/** Where git answers for a repository. */
export const cloneUrl = (origin: string, owner: string, name: string): string =>
  origin +
  "/" +
  encodeURIComponent(owner) +
  "/" +
  encodeURIComponent(name) +
  ".git";

/** `owner/name` split into its two parts, or undefined when it isn't exactly two non-empty parts. */
export function splitAgentLogin(
  login: string,
): { owner: string; name: string } | undefined {
  const parts = login.split("/");
  const [owner, name] = parts;
  if (parts.length !== 2 || owner === undefined || name === undefined)
    return undefined;
  if (owner === "" || name === "") return undefined;
  return { owner, name };
}

/**
 * The repository and the account ids of `logins` (people, organizations, owned agents as
 * `owner/name`), in one directory batch. 404 for no repository; 422 for a login nobody has, but
 * only once the Repo has read the repository to the caller (1 call, on that path alone): the
 * directory doesn't filter by visibility, so a stranger naming an unknown login must get the 404 a
 * missing repository gets, not an answer that says a private one exists.
 */
export async function writeNames(
  deps: Deps,
  owner: string,
  name: string,
  logins: readonly string[],
  texts: readonly (string | undefined)[] = [],
): Promise<{
  readonly repo: DirectoryRepo;
  readonly ids: Map<string, number>;
  /** The logins, lowercased, that name an organization, for a route that takes only people. */
  readonly orgs: ReadonlySet<string>;
  /** Who one of `texts` @mentions, as ids. */
  readonly mentionsIn: MentionsIn;
}> {
  const full = owner + "/" + name;
  const asked = loginsIn(texts, full, MAX_LOOKUP - logins.length);
  const found = await repoAndLogins(deps.directory, owner, name, [
    ...logins,
    ...asked,
  ]);
  if (found.repo === undefined) throw notFound();
  const mentionsIn: MentionsIn = (text, asked) =>
    mentionsAmong(found, text, full, asked);
  const ids = new Map<string, number>();
  const orgs = new Set<string>();
  const unknown: string[] = [];
  for (const l of logins) {
    const k = l.toLowerCase();
    const account = found.accounts.get(k);
    const id = account?.id ?? found.agents.get(k)?.id;
    if (id === undefined) unknown.push(l);
    else ids.set(k, id);
    if (account?.type === "Organization") orgs.add(k);
  }
  const [first] = unknown;
  if (first !== undefined) {
    await deps.repo.get({ repoId: found.repo.id });
    throw invalid("no such account: " + first);
  }
  return { repo: found.repo, ids, orgs, mentionsIn };
}

/**
 * Who a text @mentions, as the `mentions` and `mentionedTeams` Repo's writes take (each left out when
 * it mentions none; whether a team exists is Repo's to find), and how those `asked` for are to hear it, as their `reach`: resolved from the write's one
 * directory batch, so a login the batch had no room for mentions no one.
 */
export type MentionsIn = (
  text: string | undefined,
  asked?: ReachAsked,
) => {
  readonly mentions?: readonly number[];
  readonly mentionedTeams?: readonly string[];
  readonly reach?: { readonly [accountId: string]: ReachChoice };
};

/** `MentionsIn`, from a directory batch already read (`found`: its names, `full` its repository). */
export function mentionsAmong(
  found: WriteNames,
  text: string | undefined,
  full: string,
  asked?: ReachAsked,
): ReturnType<MentionsIn> {
  if (text === undefined || text === "") return {};
  const owner = full.slice(0, full.indexOf("/"));
  // `@owner/name` the directory found as the owner's agent, live or retired, names it, not a team.
  const prefix = owner.toLowerCase() + "/";
  const teams = candidates(text, full).teams.filter(
    (slug) =>
      !found.agents.has(prefix + slug) && !found.retired.has(prefix + slug),
  );
  const told = teams.length === 0 ? {} : { mentionedTeams: teams };
  const ids = mentionIds(found, loginsIn([text], full, MAX_LOOKUP), owner);
  if (ids.length === 0) return told;
  const reach = new Map<string, ReachChoice>();
  for (const [login, choice] of asked ?? [])
    for (const id of mentionIds(found, [login], owner))
      if (ids.includes(id)) reach.set(String(id), choice);
  return {
    ...told,
    mentions: ids,
    ...(reach.size === 0 ? {} : { reach: Object.fromEntries(reach) }),
  };
}

/** How a mentioned agent hears a comment (docs/api/pulls.md, "Reaching an agent from a comment"). */
export type ReachChoice = "now" | "send";
/** A request's `reach`: lowercased login to choice. */
export type ReachAsked = ReadonlyMap<string, ReachChoice>;

/** The most entries a request's `reach` may carry (the Repo's issues-reach.ts). */
const MAX_REACH_ASKED = 50;

/**
 * A request's `reach`, `{"<login>": "now"|"send"}`; undefined when it made no choice. Only logins
 * the text mentions count, and the Repo judges whose `now` stands.
 */
export function reachAsked(v: unknown): ReachAsked | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v))
    throw invalid('reach must be an object of login to "now" or "send"');
  const entries: readonly [string, unknown][] = Object.entries(v);
  if (entries.length > MAX_REACH_ASKED)
    throw invalid(
      "reach may name at most " + String(MAX_REACH_ASKED) + " logins",
    );
  const out = new Map<string, ReachChoice>();
  for (const [login, choice] of entries) {
    if (choice !== "now" && choice !== "send")
      throw invalid("reach." + login + ' must be "now" or "send"');
    out.set(login.replace(/^@/, "").toLowerCase(), choice);
  }
  return out;
}

/**
 * The ids `logins` mention: `owner/name` is that owned agent; a bare `@name` is the repository
 * owner's agent of that name when there is one, as the engine links it, else the person. A
 * retired agent is named where no one live is: its Inbox passes the mention on. Unknown names mention
 * no one.
 */
function mentionIds(
  found: WriteNames,
  logins: readonly string[],
  owner: string,
): readonly number[] {
  const prefix = owner.toLowerCase() + "/";
  const ids = new Set<number>();
  for (const key of logins) {
    const id = key.includes("/")
      ? (found.agents.get(key) ?? found.retired.get(key))?.id
      : (
          found.agents.get(prefix + key) ??
          found.accounts.get(key) ??
          found.retired.get(prefix + key)
        )?.id;
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

/**
 * The repository and who `texts` @mention, in one directory batch: a write that names no one
 * else (a comment, a review, an edit of a body). 404 for no repository. 1 call.
 */
export async function repoAndMentions(
  deps: Deps,
  owner: string,
  name: string,
  texts: readonly (string | undefined)[],
): Promise<{ readonly repo: DirectoryRepo; readonly mentionsIn: MentionsIn }> {
  const { repo, mentionsIn } = await writeNames(deps, owner, name, [], texts);
  return { repo, mentionsIn };
}

/**
 * Who `texts` @mention in repository `owner/name`, for a write that has the repository already (the
 * GraphQL API's, by node id): one directory batch, or no call when they mention no one.
 */
export async function mentionsOf(
  deps: Deps,
  owner: string,
  name: string,
  texts: readonly (string | undefined)[],
): Promise<MentionsIn> {
  const full = owner + "/" + name;
  const logins = loginsIn(texts, full, MAX_LOOKUP);
  if (logins.length === 0) return () => ({});
  const found = await repoAndLogins(deps.directory, owner, name, logins);
  return (text, asked) => mentionsAmong(found, text, full, asked);
}
