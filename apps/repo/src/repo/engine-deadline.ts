// How long RepoDomain waits for the engine's container to answer a call, before answering an error.
//
// A code action (a commit's `dirs`, settle's `record`, a read the cache misses, a search) opens the
// repository's packs in the container, and a container that is filling them or stuck answers late
// or never. Nothing else on that path has a deadline: not the Durable Object stub's fetch, not
// EngineDomain, not the container's own waits. githost.ai, 2026-12-16, from 19:45: comments,
// commit_files and other record writes on githost/program hung until their callers gave up, then applied a
// minute later. Past the deadline the caller gets a 503 it can retry; the engine's work goes on and
// warms its cache, so the retry usually finds it done. A queue message that times out is retried
// as any other failure, so one slow call no longer holds the repository's queue behind it.
import { HttpError } from "@githost/lib/http-error";

/**
 * 40 s: well past a warm engine's answer (milliseconds to a few seconds), and short of the minute
 * after which MCP clients and browsers give up on a request. A cold fill that runs longer finishes
 * behind the refusal.
 */
const ENGINE_CALL_MS = 40_000;

/** The Retry-After of a call past its deadline: about how long a cold fill has left by then. */
const RETRY_AFTER_S = 30;

/**
 * `call`'s answer, or past `ms` an HttpError 503 (type `engine-slow`) naming `action`. `call` isn't
 * cancelled: it runs on, and its late answer or failure is dropped.
 */
async function within<T>(
  action: string,
  call: Promise<T>,
  ms: number = ENGINE_CALL_MS,
): Promise<T> {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    late.reject(
      new HttpError({
        status: 503,
        type: "engine-slow",
        message: `engine: ${action} didn't answer within ${String(Math.round(ms / 1000))} s; try again shortly`,
        retryAfter: RETRY_AFTER_S,
      }),
    );
  }, ms);
  try {
    return await Promise.race([call, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export { ENGINE_CALL_MS, within };
