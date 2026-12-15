// Commit authors as accounts. A commit's email names an account on this host when it's one of the
// addresses githost writes: `<id>+<login>@noreply.<host>` (the id is the account), `<login>@noreply.<host>`
// (GitHub's `users.noreply.` forms too), or an agent's `<name>@agents.invalid` or
// `<owner>/<name>@agents.invalid`. Logins without an id are resolved in one directory batch. Display
// and notification only: anyone can write any email into a commit, so this is never used for access.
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
  | { readonly login: string }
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
  if (agent !== undefined) return { login: agent };
  const m = NOREPLY.exec(e);
  if (m === null) return null;
  const [, id, login, at] = m;
  if (login === undefined || at === undefined) return null;
  if (at !== host) return null;
  return id === undefined ? { login } : { id: Number(id) };
}

/**
 * Authors → accounts: the ids emails carry, and the logins they name looked up in one directory
 * batch (none when no email names a login without an id). At most MAX_OWNER_NAMES logins; past
 * them an author is unknown (null), never guessed.
 */
async function people(
  context: Repo.Context,
  emails: readonly string[],
): Promise<(a: GitAuthor) => Record_.Who> {
  const host = hostOf(context.env.PUBLIC_ORIGIN);
  const claims = new Map<string, Claim>();
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (!claims.has(k)) claims.set(k, claimOf(k, host));
  }
  const logins = [
    ...new Set(
      [...claims.values()].flatMap((c) =>
        c !== null && "login" in c ? [c.login] : [],
      ),
    ),
  ].slice(0, DirectoryPort.MAX_OWNER_NAMES);
  const ids =
    logins.length === 0
      ? new Map<string, number>()
      : (
          await context.ports.directory.codeOwners(
            context.entity.ownerId,
            logins,
          )
        ).ids;
  return (a) => {
    const c = claims.get(a.email.trim().toLowerCase()) ?? null;
    const accountId =
      c === null ? null : "id" in c ? c.id : (ids.get(c.login) ?? null);
    return { accountId, name: a.name };
  };
}

export type { GitAuthor };
export { people, claimOf };
