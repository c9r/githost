// Prewarm on intent: start a repository's engine before a person or agent needs it, so nobody
// waits on a cold container (program projects/platform/notebooks/push.md, "Cold engine").
//
// The signals are a read of the repository itself (every repository page in the web UI makes
// one, as do `gh repo view` and other clients), and `GET info/refs?service=git-receive-pack`, a
// push about to come. Each sends one engine request, `POST /repos/<key>/warm`, under waitUntil:
// the response never waits for it. In production that request goes to the repository's Engine DO,
// which starts its container if it sleeps (container.ts) and resets the inactivity timer;
// locally the engine is a native process and answers at once.
//
// Signed-in callers only: an anonymous read of a public repository (every crawler) would start a
// container per repository it touches, with no person behind it. People who push or act are
// signed in.
//
// One subrequest when it fires, counted against the request like any other engine call, and at
// most once a minute per repository per isolate: a page's other reads and a client's next
// requests don't repeat it, and the container stays up for IDLE_MS (30 min) after the last call.
import { engineFetch } from "./budget";
import type { Subject } from "./auth/can";
import type { Env } from "./env";
import { afterResponse } from "./search/seam";

/** How often one isolate re-warms a repository's engine. */
export const PREWARM_EVERY_MS = 60_000;
/** Repositories one isolate remembers having warmed (memory only; the oldest goes first). */
const REMEMBERED = 1000;

const warmed = new Map<string, number>();

/** Start the engine of the repository stored as `key` (`r<id>`) for a signed-in `who`, without waiting for it. */
export function prewarm(
  env: Env,
  key: string,
  who: Pick<Subject, "type">,
): void {
  if (who.type === "Anonymous") return;
  const now = Date.now();
  const at = warmed.get(key);
  if (at !== undefined && now - at < PREWARM_EVERY_MS) return;
  warmed.delete(key);
  if (warmed.size >= REMEMBERED) warmed.delete(warmed.keys().next().value!);
  warmed.set(key, now);
  const sent = engineFetch(env, `${env.ENGINE_URL}/repos/${key}/warm`, {
    method: "POST",
    headers: { "x-githost-secret": env.INTERNAL_SECRET ?? "" },
  }).then(
    (r) => r.body?.cancel(),
    (e) => {
      warmed.delete(key);
      console.error(`prewarm ${key}: ${(e as Error).message}`);
    },
  );
  void afterResponse(sent);
}
