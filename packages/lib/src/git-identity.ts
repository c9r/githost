// An account's commit identity: the name and email githost writes on its commits, and tells it to
// commit with (GET /api/me, mcp's whoami and instructions, a runner's job). One rule, so what they
// say can't differ. Reading an email back to an account is github-shapes' and directory's people.ts.

/** An account's commit identity: what githost writes for it, and reads back as it. */
export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * The identity githost writes for an account under `origin`'s host: the login, and
 * `<id>+<login>@noreply.<host>` with a scoped agent's `/` as `.` (GitHub's form without its
 * `users.`: an agent isn't a user). No origin, or a malformed one, gives `localhost`.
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
