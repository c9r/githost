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
// concurrent requests would all see the same shifted clock. Durable Objects' alarm times follow
// it too (devAlarms, below): workerd fires alarms by the real clock, so each is polled.
//
// GET /api/dev/r2?prefix=<p> (administrator, same switch) lists up to 100 object keys under a
// non-empty prefix (and their sizes): one R2 list, so tests can see that a deletion's sweep has run,
// and what a repository's packs weigh (tests/api/plans.ts). PUT /api/dev/r2?key=packs/<repo>/<id>.pack
// stores the body there: a pack no repository lists, as a failed push or merge leaves one.
// GET /api/dev/r2?key=<k> returns one object's bytes (404 when absent): one R2 get, so a test can
// see what storage still holds (tests/api/run.ts, a force-pushed secret out of search segments).

import type {
  AlarmInvocationInfo,
  DurableObjectSetAlarmOptions,
  DurableObjectStorage,
} from "@cloudflare/workers-types";
import { type Env, json } from "./env";

const realNow = Date.now.bind(Date);
let offset = 0;
let installed = false;

export const devClockEnabled = (env: Env): boolean => env.DEV_CLOCK === "1";

/** How far ahead a Durable Object's alarm is set at most while the dev clock is on. */
export const DEV_ALARM_POLL_MS = 2_000;

/** A Durable Object as devAlarms takes it: its alarm handler, if it has one. */
interface Alarmed {
  alarm?: ((info?: AlarmInvocationInfo) => void | Promise<void>) | undefined;
}

/**
 * Alarms on the shifted clock. workerd fires an alarm by the real clock, but every alarm time is
 * read from the shifted Date.now: an alarm due at a real time the shifted clock hadn't reached
 * fired at once, found nothing due and set itself again, re-arming every 50-100 ms on every
 * touched repository through a seed (3,493 alarm turns in one seed-demo run, 193 after), and an
 * alarm set on a clock years ahead never fired at all.
 *
 * With the dev clock on, a Durable Object's alarm times are on the shifted clock: setAlarm keeps
 * the time asked for and sets the real alarm to that moment by the offset in force, but never
 * more than DEV_ALARM_POLL_MS ahead, because the clock may move before then (a test puts it back
 * to real time and waits for a grace to pass). When the real alarm fires before the time asked
 * for on the shifted clock, it is set again the same way and the handler doesn't run; once due,
 * the handler runs. getAlarm reports the time asked for.
 */
export function devAlarms(
  storage: DurableObjectStorage,
  obj: Alarmed,
  env: object,
): void {
  if (!("DEV_CLOCK" in env) || env.DEV_CLOCK !== "1") return;
  const set = storage.setAlarm.bind(storage);
  const get = storage.getAlarm.bind(storage);
  const remove = storage.deleteAlarm.bind(storage);
  let wanted: number | undefined;
  const arm = (at: number, options?: DurableObjectSetAlarmOptions) =>
    set(Math.min(at - offset, realNow() + DEV_ALARM_POLL_MS), options);
  storage.setAlarm = (at, options) => {
    wanted = typeof at === "number" ? at : at.getTime();
    return arm(wanted, options);
  };
  storage.getAlarm = async (options) => {
    const at = await get(options);
    if (at === null) return null;
    return wanted ?? at + offset;
  };
  storage.deleteAlarm = (options) => {
    wanted = undefined;
    return remove(options);
  };
  const handler = obj.alarm;
  if (handler === undefined) return;
  obj.alarm = async (info) => {
    if (wanted !== undefined && Date.now() < wanted) {
      await arm(wanted);
      return;
    }
    wanted = undefined;
    await handler.call(obj, info);
  };
}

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
    await env.packs.put(key, await req.arrayBuffer());
    return json({ key }, 201);
  }
  const key = url.searchParams.get("key");
  if (key !== null) {
    const o = await env.packs.get(key);
    if (o === null) return json({ error: "not found" }, 404);
    return new Response(o.body, {
      headers: { "content-type": "application/octet-stream" },
    });
  }
  const prefix = url.searchParams.get("prefix") ?? "";
  if (prefix === "") return json({ error: "prefix is required" }, 400);
  const l = await env.packs.list({ prefix, limit: 100 });
  return json({
    keys: l.objects.map((o) => o.key),
    sizes: l.objects.map((o) => o.size),
    truncated: l.truncated,
  });
}
