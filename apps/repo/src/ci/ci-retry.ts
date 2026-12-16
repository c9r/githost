// What the ci aspect's queued work shares: when to try again, and what went wrong.
import type { JobPerms } from "@githost/lib/claims";

/** The wait before try `tries` (1-based): 15 s, 30 s, 1 min, 2 min, 4 min, then every 5 min. */
function retryDelay(tries: number): number {
  return Math.min(15_000 * 2 ** Math.max(0, tries - 1), 5 * 60_000);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Permissions for code that isn't the repository's own: read at most, whatever it asks (as GitHub's). */
function readOnly(perms: JobPerms): JobPerms {
  return Object.fromEntries(
    Object.keys(perms).map((k) => [k, "read"]),
  ) as JobPerms;
}

export { messageOf, readOnly, retryDelay };
