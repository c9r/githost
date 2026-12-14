// Commit authors and committers as accounts (GitHub's `author` / `committer` beside `commit.author`):
// a commit's email names an account when it's a noreply address of this host,
// `<id>+<login>@noreply.<host>` (what githost writes, accounts/git-identity.ts; the id must be the
// account's), `<login>@noreply.<host>`, GitHub's `users.noreply.<host>` forms of both, or the older
// `<login>@githost`, which githost wrote before. One Registry call per request (Registry.accounts, at most
// 1000 logins), only when some email matched. Other emails stay null: accounts keep no emails
// (plat-accounts). Display only: anyone can write any email into a commit, so never use this for
// access.
import { simpleUser } from "../api/shapes";
import { type Env } from "../env";
import type { AccountRef } from "../directory/directory";
import { lookupAccounts } from "../registry-client";

const NOREPLY = /^(?:(\d+)\+)?([^@+\s]+)@(?:users\.)?noreply\.(.+)$/;
const OWN = /^([^@+\s]+)@githost$/;

type Named = { login: string; id: number | undefined };

/** The login (and id, if the address carries one) an email names on this host, or undefined. */
export function emailLogin(email: string, origin: string): Named | undefined {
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

export type Person = ReturnType<typeof simpleUser> | null;

/**
 * For each email, the account it names (GitHub's simple user), or null. Emails beyond 1000
 * distinct logins stay null.
 */
export async function commitPeople(
  env: Env,
  origin: string,
  emails: string[],
): Promise<(email: string) => Person> {
  const named = new Map<string, Named>();
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (named.has(k)) continue;
    const l = emailLogin(k, origin);
    if (l !== undefined) named.set(k, l);
  }
  const logins = [...new Set([...named.values()].map((l) => l.login))].slice(
    0,
    1000,
  );
  const accounts = new Map<string, AccountRef>();
  if (logins.length > 0)
    for (const a of await lookupAccounts(env, logins))
      accounts.set(a.login.toLowerCase(), a);
  return (email) => {
    const l = named.get(email.trim().toLowerCase());
    if (l === undefined) return null;
    const a = accounts.get(l.login);
    if (
      a === undefined ||
      a.type === "Organization" ||
      (l.id !== undefined && l.id !== a.id)
    )
      return null;
    return simpleUser(origin, {
      id: a.id,
      login: a.login,
      type: a.type,
      owner: a.owner,
      ...(a.ownerType !== undefined ? { ownerType: a.ownerType } : {}),
    });
  };
}
