// Which account a commit email names on this host, for showing an author's account beside the
// author (GitHub's `author` beside `commit.author`): the gateway's pulls/people.ts, resolved through
// the directory (read.ts) instead of the Registry. web's pages and @githost/rest's commits share it.
//
// A noreply address of this host names one: `<id>+<login>@noreply.<host>` (what githost writes; the
// id must be the account's), `<login>@noreply.<host>`, GitHub's `users.noreply.<host>` forms of both,
// or the older `<login>@githost`. People and organizations are directory accounts, found by login
// (an old login follows its redirect) and checked against the id when the address carries one;
// an organization names no author. An agent is an owned agent (design/directory.md): its id is in
// its owner's block (isAgentId), its login is `<owner>/<name>`, and its address is shown as a Bot
// when the block's owner is the account the login's owner part names. The name itself is the
// address's claim, as every commit email is.
//
// Display only: anyone can write any email into a commit, so never use this for access.
//
// Cost: at most 2 D1 reads, in parallel: the logins (and agents' owners' logins), and the agents'
// blocks when an address names an agent. None when no address is this host's.

import {
  MAX_LOOKUP,
  accountsByLogins,
  isAgentId,
  ownersOfAgents,
  type Reads,
} from "./read.ts";

const NOREPLY = /^(?:(\d+)\+)?([^@+\s]+)@(?:users\.)?noreply\.(.+)$/;
const OWN = /^([^@+\s]+)@githost$/;

/** The login an email names, and the account id when the address carries one. */
export interface EmailLogin {
  login: string;
  id: number | undefined;
}

/** An account a commit email names, as the pages show it beside the author. */
export interface Person {
  login: string;
  type: "User" | "Bot";
}

/** The login (and id, if the address carries one) an email names on this host, or undefined. */
export function emailLogin(
  email: string,
  origin: string,
): EmailLogin | undefined {
  const e = email.trim().toLowerCase();
  const m = NOREPLY.exec(e);
  if (m !== null) {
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

/** An agent's address: an agent id, and a login `<owner>/<name>`. */
const agentParts = (
  l: EmailLogin,
): { id: number; owner: string; name: string } | undefined => {
  if (l.id === undefined || !isAgentId(l.id)) return undefined;
  const slash = l.login.indexOf("/");
  if (slash <= 0 || slash === l.login.length - 1) return undefined;
  return {
    id: l.id,
    owner: l.login.slice(0, slash),
    name: l.login.slice(slash + 1),
  };
};

/** For each email, the account it names on this host, or null. */
export async function commitPeople(
  r: Reads,
  origin: string,
  emails: readonly string[],
): Promise<(email: string) => Person | null> {
  const named = new Map<string, EmailLogin>();
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (named.has(k)) continue;
    const l = emailLogin(k, origin);
    if (l !== undefined) named.set(k, l);
  }
  const agentIds = new Set<number>();
  const logins = new Set<string>();
  for (const l of named.values()) {
    const a = agentParts(l);
    if (a !== undefined) {
      agentIds.add(a.id);
      logins.add(a.owner);
    } else if (l.id === undefined || !isAgentId(l.id)) logins.add(l.login);
  }
  const [accounts, owners] = await Promise.all([
    accountsByLogins(r, [...logins].slice(0, MAX_LOOKUP)),
    ownersOfAgents(r, [...agentIds].slice(0, MAX_LOOKUP)),
  ]);
  return (email) => {
    const l = named.get(email.trim().toLowerCase());
    if (l === undefined) return null;
    const agent = agentParts(l);
    if (agent !== undefined) {
      const owner = accounts.get(agent.owner);
      return owner !== undefined && owners.get(agent.id) === owner.id
        ? { login: `${owner.login}/${agent.name}`, type: "Bot" }
        : null;
    }
    if (l.id !== undefined && isAgentId(l.id)) return null;
    const a = accounts.get(l.login);
    if (a === undefined || a.type !== "User") return null;
    if (l.id !== undefined && l.id !== a.id) return null;
    return { login: a.login, type: "User" };
  };
}
