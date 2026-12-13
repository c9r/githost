// Prewarm on intent to push: start a repository's engine while git builds the pack it's about to
// send, so the push doesn't wait on a cold container (program projects/platform/notebooks/push.md,
// "Cold engine"). The signal is `GET info/refs?service=git-receive-pack` from a writer (index.ts).
// It sends one engine request, `POST /repos/<key>/warm`, under waitUntil: the response never waits
// for it. In production that request goes to the repository's Engine DO, which starts its
// container if it sleeps (container.ts); locally the engine is a native process and answers at once.
//
// Only on a push. A read of the repository used to prewarm too, but a page that needs the engine
// calls it anyway, and one that doesn't kept a 6 GiB container up for ENGINE_IDLE_MS for nothing
// (engine-ceiling). Signed-in callers only, and a budget: an up-to-date `git push` asks for
// info/refs and sends nothing, so without one a loop of no-op pushes over many repositories could
// start a container per repository.
//
// One subrequest when it fires, counted against the request like any other engine call; at most
// once a minute per repository, and at most PREWARM_BUDGET repositories a minute, per isolate.
import { engineFetch } from "./budget";
import type { Subject } from "./auth/can";
import type { Env } from "./env";
import { afterResponse } from "./search/seam";

/** How often one isolate re-warms a repository's engine. */
export const PREWARM_EVERY_MS = 60_000;
/** Repositories one isolate remembers having warmed (memory only; the oldest goes first). */
const REMEMBERED = 1000;
/** The most repositories one isolate prewarms in a minute; past it, a push starts its engine itself. */
export const PREWARM_BUDGET = 30;

const warmed = new Map<string, number>();
/** This minute's prewarms: when the window opened and how many it has sent. */
const spent = { since: 0, n: 0 };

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
  if (now - spent.since >= PREWARM_EVERY_MS) {
    spent.since = now;
    spent.n = 0;
  }
  if (spent.n >= PREWARM_BUDGET) return;
  spent.n++;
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
