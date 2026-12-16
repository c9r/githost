// Commit authors as accounts. A commit's email names an account on this host when it's one of the
// addresses githost writes: `<id>+<login>@noreply.<host>` (the id is the account), `<login>@noreply.<host>`
// (GitHub's `users.noreply.` forms too), or an agent's `<name>@agents.invalid` or
// `<owner>/<name>@agents.invalid`, a bare name being the owner's agent of that name first, as a mention
// is. Logins without an id are resolved in one directory batch. Display and notification only: anyone can write any email into a commit, so this is never used for access.
import type * as Repo from "../repo/repo.ts";
import * as DirectoryPort from "../repo/directory-port.ts";
import type * as Record_ from "./record.ts";

const NOREPLY = /^(?:(\d+)\+)?([^@+\s]+)@(?:users\.)?noreply\.(.+)$/;
const AGENT =
  /^([a-z0-9][a-z0-9-]{0,38}(?:\/[a-z0-9][a-z0-9._-]{0,38})?)@agents\.invalid$/;

/** An author as git writes it. */
interface GitAuthor {
  readonly name: string;
  readonly email: string;
}

type Claim =
  | { readonly id: Repo.AccountId }
  | { readonly login: string; readonly agent?: true }
  | null;

function hostOf(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return "localhost";
  }
}

/** What an email claims on this host: an account id, a login to look up, or nothing. */
function claimOf(email: string, host: string): Claim {
  const e = email.trim().toLowerCase();
  const agent = AGENT.exec(e)?.[1];
  if (agent !== undefined) return { login: agent, agent: true };
  const m = NOREPLY.exec(e);
  if (m === null) return null;
  const [, id, login, at] = m;
  if (login === undefined || at === undefined) return null;
  if (at !== host) return null;
  return id === undefined ? { login } : { id: Number(id) };
}

/** The most accounts one pass asks about: a push that answers more tells the rest as it does anyone. */
const MAX_CHECKED = 1000;

/** Authors as accounts, and the accounts @names name. */
interface People {
  readonly who: (a: GitAuthor) => Record_.Who;
  /** A mentioned or assigned name's account: a bare name is the owner's agent of that name first, then the login. */
  readonly account: (name: string) => Repo.AccountId | null;
  /** The repository's owner, when it was read (a name asked, or `owner` asked): an organization or not. */
  readonly owner: { readonly organization: boolean } | null;
  /** Of those asked about, the accounts revoked or retired: nobody is there to hear. */
  readonly ended: ReadonlySet<Repo.AccountId>;
}

/**
 * Authors and names → accounts: the ids emails carry, then one directory batch for the logins emails
 * and names name (with the repository's owner, read in the same batch), then, when any name is bare,
 * one more for the owner's agents of those names. At most MAX_OWNER_NAMES names a batch; past them a
 * name is unknown (null), never guessed. `owner`: read the owner even with no name to look up.
 * `check` names accounts, once the rest are known, to ask about being at work still (one more). 0 to
 * 3 subrequests.
 */
async function people(
  context: Repo.Context,
  emails: readonly string[],
  names: readonly string[] = [],
  owner = false,
  check: (found: People) => readonly Repo.AccountId[] = () => [],
): Promise<People> {
  const host = hostOf(context.env.PUBLIC_ORIGIN);
  const claims = new Map<string, Claim>();
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (!claims.has(k)) claims.set(k, claimOf(k, host));
  }
  const named = [...new Set(names.map((n) => n.toLowerCase()))];
  const logins = [
    ...new Set([
      ...[...claims.values()].flatMap((c) =>
        c !== null && "login" in c ? [c.login] : [],
      ),
      ...named,
    ]),
  ].slice(0, DirectoryPort.MAX_OWNER_NAMES);
  const first =
    logins.length === 0 && !owner
      ? { owner: null, ids: new Map<string, number>() }
      : await context.ports.directory.codeOwners(
          context.entity.ownerId,
          logins,
        );
  const bare = [
    ...new Set([
      ...named,
      ...[...claims.values()].flatMap((c) =>
        c !== null && "agent" in c ? [c.login] : [],
      ),
    ]),
  ].filter((n) => !n.includes("/"));
  const ownerLogin = first.owner?.login.toLowerCase();
  const agents =
    bare.length === 0 || ownerLogin === undefined
      ? new Map<string, number>()
      : (
          await context.ports.directory.codeOwners(
            context.entity.ownerId,
            bare
              .map((n) => ownerLogin + "/" + n)
              .slice(0, DirectoryPort.MAX_OWNER_NAMES),
          )
        ).ids;
  const account = (name: string): Repo.AccountId | null => {
    const n = name.toLowerCase();
    if (!n.includes("/") && ownerLogin !== undefined) {
      const agent = agents.get(ownerLogin + "/" + n);
      if (agent !== undefined) return agent;
    }
    return first.ids.get(n) ?? null;
  };
  const found: People = {
    who: (a) => {
      const c = claims.get(a.email.trim().toLowerCase()) ?? null;
      const accountId =
        c === null
          ? null
          : "id" in c
            ? c.id
            : "agent" in c
              ? account(c.login)
              : (first.ids.get(c.login) ?? null);
      return { accountId, name: a.name };
    },
    account,
    ended: new Set(),
    owner:
      first.owner === null ? null : { organization: first.owner.organization },
  };
  const ids = [...new Set(check(found))].slice(0, MAX_CHECKED);
  return ids.length === 0
    ? found
    : { ...found, ended: await context.ports.directory.ended(ids) };
}

export type { GitAuthor, People };
export { people, claimOf };
