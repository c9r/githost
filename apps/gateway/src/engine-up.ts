// Whether the local engine is up. In production the engine is a Container the Engine DO starts on
// demand, and a cold start is normal (container.ts). Locally (scripts/serve.ts) it is a native
// process at ENGINE_URL that serve starts beside the gateway, and the gateway can answer before
// the engine has finished building or after it has died. Then nothing that needs the engine can
// work: healthz says not ready, and every call that reaches for the engine answers 503 with
// Retry-After, never a 500, a 502 or a dropped connection.

/** How long a client is asked to wait before trying again, in seconds. */
export const ENGINE_RETRY_AFTER_S = 5;

/** The local engine didn't answer: thrown by engineFetch (budget.ts), answered by `engineNotUp`. */
export class EngineNotUp extends Error {
  constructor(
    readonly engineUrl: string,
    cause: unknown,
  ) {
    super(
      `the engine at ${engineUrl} isn't answering (${cause instanceof Error ? cause.message : String(cause)})`,
    );
    this.name = "EngineNotUp";
  }
}

/** The 503 for a request that needed an engine that isn't up. */
export function engineNotUp(e: Error): Response {
  return new Response(
    `githost isn't ready: ${e.message}. Try again shortly.\n`,
    {
      status: 503,
      headers: {
        "retry-after": String(ENGINE_RETRY_AFTER_S),
        "content-type": "text/plain; charset=utf-8",
      },
    },
  );
}

/** The most of an engine's failure text a 503 repeats. */
const ENGINE_FAILURE_CHARS = 300;

/**
 * The 503 for an engine that answered but failed a call (a 5xx, or a 4xx other than a bad request):
 * likeliest under load, so the client is told to come back, with Retry-After, rather than handed a
 * bare 500. The engine's own words, cut short, say what failed.
 */
export function engineBusy(status: number, text: string): Response {
  const why = text.trim().slice(0, ENGINE_FAILURE_CHARS);
  return new Response(
    `githost couldn't serve this just now (engine ${String(status)}${why === "" ? "" : ": " + why}). Try again in ${String(ENGINE_RETRY_AFTER_S)} s.\n`,
    {
      status: 503,
      headers: {
        "retry-after": String(ENGINE_RETRY_AFTER_S),
        "content-type": "text/plain; charset=utf-8",
      },
    },
  );
}

/**
 * Whether `e` is a Durable Object's overload or transient failure, as the runtime marks it
 * (`.overloaded`, `.retryable`): one object kept up with less than was asked of it, so the
 * request can come back later. Anything else is a bug and stays one.
 */
export function objectBusy(e: unknown): e is Error {
  if (!(e instanceof Error)) return false;
  const marked = e as Error & { overloaded?: unknown; retryable?: unknown };
  return marked.overloaded === true || marked.retryable === true;
}

/** The 503 for a request a busy Durable Object couldn't serve: come back, with Retry-After. */
export function objectBusyResponse(): Response {
  return new Response(
    `githost is busy with this repository just now. Try again in ${String(ENGINE_RETRY_AFTER_S)} s.\n`,
    {
      status: 503,
      headers: {
        "retry-after": String(ENGINE_RETRY_AFTER_S),
        "content-type": "text/plain; charset=utf-8",
      },
    },
  );
}

/**
 * healthz's answer about the engine. In production (an EngineDomain binding) there's nothing to
 * check: the Container starts when a request needs it. Locally, one request to the engine's own
 * /health: ok, or why not.
 */
export async function engineHealth(
  env: { ENGINE_URL?: string; EngineDomain?: unknown },
  fetcher: typeof fetch,
): Promise<string | null> {
  if (
    env.EngineDomain !== undefined ||
    env.ENGINE_URL === undefined ||
    env.ENGINE_URL === ""
  )
    return null;
  try {
    const res = await fetcher(`${env.ENGINE_URL}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    await res.body?.cancel();
    return res.ok
      ? null
      : `the engine at ${env.ENGINE_URL} answered ${res.status}`;
  } catch (e) {
    return new EngineNotUp(env.ENGINE_URL, e).message;
  }
}
