// The hooks Worker (program system-design.md; design/hooks-runtime.md): a repository's push hooks,
// run in the Worker Loader's sandbox, in a leaf that holds no secret, no storage and no binding but
// the Loader. repo calls it for every ref update, by service binding, which is the only way in:
// it has no public route, and nothing it holds needs a claim to guard it.
//
// Three JSON routes, one Loader call each: POST /register, /push and /pushed. Each loads the
// repository's register.ts beside the runtime (sandbox.ts) with no network and no bindings, under
// HOOK_LIMITS, raced against HOOKS_WALL_MS, and answers what the runtime said, unchecked: repo
// checks it. A call that didn't run answers why (hooks off, timed out, threw), never a 5xx.
import type { ExportedHandler, WorkerLoader } from "@cloudflare/workers-types";
import {
  HOOK_LIMITS,
  HOOKS_OFF,
  HOOKS_WALL_MS,
  ROUTES,
  type HooksAnswer,
  type HooksBundle,
} from "./contract.ts";
import type { HooksEnv } from "./env.ts";
import { mainModule, RUNTIME_VERSION } from "./sandbox.ts";

/** The date hook isolates run at (config/worker-config.ts COMPATIBILITY_DATE). */
const COMPATIBILITY_DATE = "2026-12-01";

class TimedOut extends Error {}

/**
 * One call to `b`'s isolate, at `path` with `input` as its JSON body: no network, no bindings,
 * CPU-capped; raced against HOOKS_WALL_MS.
 */
async function call(
  loader: WorkerLoader,
  b: HooksBundle,
  path: string,
  input: unknown,
): Promise<HooksAnswer> {
  const t = Date.now();
  const worker = loader.get(`${b.key}:${b.bundle}:${RUNTIME_VERSION}`, () =>
    Promise.resolve({
      compatibilityDate: COMPATIBILITY_DATE,
      mainModule: "main.js",
      modules: { "main.js": mainModule(), "register.js": b.code },
      globalOutbound: null,
      env: {},
      limits: HOOK_LIMITS,
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = async (): Promise<unknown> => {
      const res = await worker.getEntrypoint().fetch(`https://hook${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input ?? null),
      });
      if (!res.ok) throw new Error(`the runtime answered ${res.status}`);
      return res.json();
    };
    const result = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new TimedOut("timed out")),
          HOOKS_WALL_MS,
        );
      }),
    ]);
    return { ran: true, result, ms: Date.now() - t };
  } catch (e) {
    const timedOut = e instanceof TimedOut;
    return {
      ran: false,
      why: timedOut ? "timeout" : "threw",
      message: timedOut
        ? `timed out after ${HOOKS_WALL_MS / 1000} s`
        : `couldn't run: ${e instanceof Error ? e.message : String(e)}`,
      ms: Date.now() - t,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The request's bundle, or why it isn't one. */
function bundleOf(body: unknown): HooksBundle | string {
  if (!isObject(body)) return "the body isn't a JSON object";
  const { key, bundle, code } = body;
  if (typeof key !== "string" || key === "") return "key: a string";
  if (typeof bundle !== "string" || bundle === "") return "bundle: a string";
  if (typeof code !== "string") return "code: a string";
  return { key, bundle, code };
}

export async function handle(req: Request, env: HooksEnv): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (
    path !== ROUTES.register &&
    path !== ROUTES.push &&
    path !== ROUTES.pushed
  )
    return json({ message: "not found" }, 404);
  if (req.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ message: "the body isn't JSON" }, 400);
  }
  const b = bundleOf(body);
  if (typeof b === "string") return json({ message: b }, 400);
  const loader = env.HookLoader;
  if (loader === undefined) {
    const off: HooksAnswer = {
      ran: false,
      why: "off",
      message: HOOKS_OFF,
      ms: 0,
    };
    return json(off);
  }
  // The runtime checks its input's shape itself, and repo checks what comes back: passed as given.
  const input = isObject(body) ? body.input : undefined;
  return json(await call(loader, b, path, input));
}

export default {
  fetch: (req, env) => handle(req, env),
} satisfies ExportedHandler<HooksEnv>;
