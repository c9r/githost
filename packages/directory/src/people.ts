// Which account a commit email names on this host, for showing an author's account beside the
// author (GitHub's `author` beside `commit.author`): the gateway's pulls/people.ts, resolved through
// the directory (read.ts) instead of the Registry. web's pages and @githost/rest's commits share it.
//
// A noreply address of this host names one: `<id>+<login>@noreply.<host>` (what githost writes; the
// id must be the account's), `<login>@noreply.<host>`, GitHub's `users.noreply.<host>` forms of both,
// or the older `<login>@githost`. People and organizations are directory accounts, found by login
// (an old login follows its redirect) and checked against the id when the address carries one;
// an organization names no author. An agent is an owned agent (design/directory.md), found by its
// login `<owner>/<name>`, which githost writes as `<owner>.<name>` in an address (each `.` is tried),
// and checked against its id when the address carries one. The name itself is the address's
// claim, as every commit email is.
//
// Display only: anyone can write any email into a commit, so never use this for access.
//
// Cost: at most 2 D1 reads, in parallel: people by login, and agents by `owner/name`. Each is skipped
// when nothing asks it (none when no address is this host's).

import {
  MAX_LOOKUP,
  accountsByLogins,
  agentsByLogins,
  isAgentId,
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
  /** The account's id, as GitHub's `author.id` has it. */
  id: number;
  type: "User" | "Bot";
  /** An agent's owner (our `agent_owner`); absent for a person. */
  owner?: { login: string; type: "User" | "Organization" };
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

/**
 * The `owner/name` logins an address's login may be: as written when it has a `/`, and where it
 * has none, the `/` at each `.` (githost writes a scoped agent's `/` as `.`, docs/api/auth.md;
 * a login may hold a `.` too, so each place is a candidate, and the directory says which is one).
 */
const agentLogins = (login: string): string[] => {
  if (login.includes("/")) return [login];
  const out: string[] = [];
  for (
    let i = login.indexOf(".");
    i > 0 && i < login.length - 1;
    i = login.indexOf(".", i + 1)
  )
    out.push(login.slice(0, i) + "/" + login.slice(i + 1));
  return out;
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
  // People by login; agents by `owner/name` (retired ones too: a commit stays theirs).
  const logins = new Set<string>();
  const agentAsked = new Set<string>();
  for (const l of named.values()) {
    if (l.id === undefined || !isAgentId(l.id)) logins.add(l.login);
    if (l.id === undefined || isAgentId(l.id))
      for (const a of agentLogins(l.login)) agentAsked.add(a);
  }
  const [accounts, agents] = await Promise.all([
    accountsByLogins(r, [...logins].slice(0, MAX_LOOKUP)),
    agentsByLogins(r, [...agentAsked].slice(0, MAX_LOOKUP), "retired-too"),
  ]);
  return (email) => {
    const l = named.get(email.trim().toLowerCase());
    if (l === undefined) return null;
    // A person's login, when it is one and the address names no agent's id.
    if (l.id === undefined || !isAgentId(l.id)) {
      const a = accounts.get(l.login);
      if (a !== undefined && a.type === "User")
        return l.id === undefined || l.id === a.id
          ? { login: a.login, id: a.id, type: "User" }
          : null;
    }
    // An agent: the one its login names, whose id is the address's when the address carries one.
    for (const asked of agentLogins(l.login)) {
      const g = agents.get(asked);
      if (g !== undefined && (l.id === undefined || l.id === g.id))
        return {
          login: `${g.owner}/${g.name}`,
          id: g.id,
          type: "Bot",
          owner: { login: g.owner, type: g.ownerType },
        };
    }
    return null;
  };
}
