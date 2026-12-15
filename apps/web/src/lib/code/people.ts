// Which account a commit email names on this host, for showing an author's account beside the
// author (GitHub's `author` beside `commit.author`). Ported from the gateway's pulls/people.ts.
// A noreply address of this host names one: `<id>+<login>@noreply.<host>` (what githost writes;
// the id must be the account's), `<login>@noreply.<host>`, GitHub's `users.noreply.<host>` forms
// of both, or the older `<login>@githost`. Display only: anyone can write any email into a commit,
// so never use this for access.

const NOREPLY = /^(?:(\d+)\+)?([^@+\s]+)@(?:users\.)?noreply\.(.+)$/;
const OWN = /^([^@+\s]+)@githost$/;

/** The login an email names, and the account id when the address carries one. */
export interface EmailLogin {
  login: string;
  id: number | undefined;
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
