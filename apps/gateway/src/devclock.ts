// A settable clock for local demo seeding only (scripts/seed-demo.ts), so seeded events carry
// times spread over days instead of all reading "just now".
//
// Off unless the gateway runs with DEV_CLOCK=1, which only scripts/serve.ts sets, and only when
// GITHOST_DEV_CLOCK=1 is in its environment (scripts/ui-shots.ts does that). Production config
// never sets it, and acceptance:serve leaves it off. When off, PUT /api/dev/clock is a 404 and
// Date.now is untouched.
//
// PUT /api/dev/clock {"at": "<ISO time>"} (administrator bearer token) makes Date.now read `at`
// from that moment on, advancing in real time; {"at": null} goes back to the real clock. It moves
// a process-wide offset: locally the gateway and its Durable Objects share one isolate, so every
// timestamp the host records (events, ref log, reviews, comments) follows it. Seeding is serial;
// concurrent requests would all see the same shifted clock.
//
// GET /api/dev/r2?prefix=<p> (administrator, same switch) lists up to 100 object keys under a
// non-empty prefix (and their sizes): one R2 list, so tests can see that a deletion's sweep has run,
// and what a repository's packs weigh (tests/api/plans.ts). PUT /api/dev/r2?key=packs/<repo>/<id>.pack
// stores the body there: a pack no repository lists, as a failed push or merge leaves one.
// GET /api/dev/r2?key=<k> returns one object's bytes (404 when absent): one R2 get, so a test can
// see what storage still holds (tests/api/run.ts, a force-pushed secret out of search segments).

import { type Env, json } from "./env";

const realNow = Date.now.bind(Date);
let offset = 0;
let installed = false;

export const devClockEnabled = (env: Env): boolean => env.DEV_CLOCK === "1";

export async function devClock(
  req: Request,
  env: Env,
  isAdmin: boolean,
): Promise<Response> {
  if (!devClockEnabled(env)) return json({ error: "not found" }, 404);
  if (!isAdmin) return json({ error: "unauthorized" }, 401);
  if (req.method === "GET")
    return json({ now: new Date(Date.now()).toISOString(), offsetMs: offset });
  if (req.method !== "PUT") return json({ error: "method not allowed" }, 405);
  let body: unknown;
  try {
    body = await req.json<unknown>();
  } catch {
    return json({ error: 'body must be JSON: {"at": ISO time | null}' }, 400);
  }
  const at =
    typeof body === "object" && body !== null && "at" in body
      ? body.at
      : undefined;
  if (at === null) {
    offset = 0;
  } else {
    const t = typeof at === "string" ? Date.parse(at) : NaN;
    if (Number.isNaN(t))
      return json({ error: "at must be an ISO time or null" }, 400);
    offset = t - realNow();
  }
  if (!installed) {
    installed = true;
    Date.now = () => realNow() + offset;
  }
  return json({ now: new Date(Date.now()).toISOString(), offsetMs: offset });
}

export async function devR2(
  req: Request,
  url: URL,
  env: Env,
  isAdmin: boolean,
): Promise<Response> {
  if (!devClockEnabled(env)) return json({ error: "not found" }, 404);
  if (!isAdmin) return json({ error: "unauthorized" }, 401);
  if (req.method === "PUT") {
    // What a push or merge leaves when it fails after its upload (tests/api/orphans.ts).
    const key = url.searchParams.get("key") ?? "";
    if (!/^packs\/[^/]+\/[A-Za-z0-9-]+\.pack$/.test(key))
      return json({ error: "key must be packs/<repo>/<id>.pack" }, 400);
    await env.PACKS.put(key, await req.arrayBuffer());
    return json({ key }, 201);
  }
  const key = url.searchParams.get("key");
  if (key !== null) {
    const o = await env.PACKS.get(key);
    if (o === null) return json({ error: "not found" }, 404);
    return new Response(o.body, {
      headers: { "content-type": "application/octet-stream" },
    });
  }
  const prefix = url.searchParams.get("prefix") ?? "";
  if (prefix === "") return json({ error: "prefix is required" }, 400);
  const l = await env.PACKS.list({ prefix, limit: 100 });
  return json({
    keys: l.objects.map((o) => o.key),
    sizes: l.objects.map((o) => o.size),
    truncated: l.truncated,
  });
}
