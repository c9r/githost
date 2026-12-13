// Commit authors and committers as accounts (GitHub's `author` / `committer` beside `commit.author`):
// a commit's email names an account when it's a noreply address of this host,
// `<id>+<login>@users.noreply.<host>` (the id must be the account's) or the older
// `<login>@users.noreply.<host>`, or `<login>@githost`, the address githost itself writes for
// merges, squashes and suggestions. One Registry call per request (Registry.accounts, at most
// 1000 logins), only when some email matched. Other emails stay null: accounts keep no emails
// (plat-accounts). Display only: anyone can write any email into a commit, so never use this for
// access.
import { simpleUser } from "../api/shapes";
import { type Env } from "../env";
import type { AccountRef } from "../registry";
import { lookupAccounts } from "../registry-client";

const NOREPLY = /^(?:(\d+)\+)?([^@+\s]+)@users\.noreply\.(.+)$/;
const OWN = /^([^@+\s]+)@githost$/;

/** The login (and id, if the address carries one) an email names on this host, or null. */
export function emailLogin(
  email: string,
  origin: string,
): { login: string; id: number | null } | null {
  const e = email.trim().toLowerCase();
  const m = NOREPLY.exec(e);
  if (m) {
    const [, id, login, host] = m;
    if (login === undefined || host === undefined) return null;
    const u = new URL(origin);
    return host === u.host.toLowerCase() || host === u.hostname.toLowerCase()
      ? { login, id: id ? Number(id) : null }
      : null;
  }
  const own = OWN.exec(e)?.[1];
  return own !== undefined && own !== "githost"
    ? { login: own, id: null }
    : null;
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
  const named = new Map<string, { login: string; id: number | null }>();
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (named.has(k)) continue;
    const l = emailLogin(k, origin);
    if (l) named.set(k, l);
  }
  const logins = [...new Set([...named.values()].map((l) => l.login))].slice(
    0,
    1000,
  );
  const accounts = new Map<string, AccountRef>();
  if (logins.length)
    for (const a of await lookupAccounts(env, logins))
      accounts.set(a.login.toLowerCase(), a);
  return (email) => {
    const l = named.get(email.trim().toLowerCase());
    const a = l && accounts.get(l.login);
    if (!a || a.type === "Organization" || (l.id !== null && l.id !== a.id))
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
