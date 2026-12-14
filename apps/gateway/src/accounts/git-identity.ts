// An account's git identity: the name and email its commits carry, whoever writes them (githost's
// merges, squashes, suggestions and file commits; CI and runner sessions; an agent told how to
// commit). The name is the login; the email is `<id>+<login>@noreply.<host>`, GitHub's form without
// its `users.` (an agent isn't a user). A scoped agent's `/` becomes `.` in the email. Reading
// (pulls/people.ts) also takes GitHub's `users.noreply.<host>`, the older `<login>@githost` and
// `<name>@agents.invalid`, which githost and its agents used to write.
import type { Env } from "../env";

/** The host commit emails are under: PUBLIC_ORIGIN's hostname, or `localhost` without one. */
export function noreplyHost(env: Pick<Env, "PUBLIC_ORIGIN">): string {
  const o = env.PUBLIC_ORIGIN?.trim() ?? "";
  if (o === "") return "localhost";
  try {
    return new URL(o).hostname.toLowerCase();
  } catch {
    return "localhost";
  }
}

export interface GitIdentity {
  name: string;
  email: string;
}

/** `login`'s identity under `host`; without an id (a login known only by name), `<login>@noreply.<host>`. */
export function gitIdentity(
  a: { login: string; id?: number | null | undefined },
  host: string,
): GitIdentity {
  const local = a.login.replace(/\//g, ".");
  const id = a.id !== undefined && a.id !== null && a.id > 0 ? `${a.id}+` : "";
  return { name: a.login, email: `${id}${local}@noreply.${host}` };
}
