import { type Env, json, timingSafeEqual } from "../env";

/**
 * `POST /internal/setup/migrate`: `pnpm selfhost` calls it right after deploying, so every store's
 * schema is current before the command reports success. Workers read D1 directly, and a writer
 * that applies its migrations only when it next wakes might stay asleep for hours after a deploy.
 *
 * It answers only to `SETUP_TOKEN`, a secret the command generates afresh on every run and
 * uploads with the deploy. That token is good for these routes and nothing else. Without it set,
 * the route doesn't exist (404).
 *
 * Each entry of MIGRATORS wakes one writer and applies its pending migrations, idempotently,
 * returning `{ "<aspect>": version }`. The list is fixed, so the request's subrequests are too
 * (one per entry). Should it ever grow past a handful, page it: the body's `next` is a cursor
 * (an index into MIGRATORS), and the command calls again until `next` is null.
 */
export type Migrator = (env: Env) => Promise<Record<string, number>>;

export const MIGRATORS: Migrator[] = [
  // D1 writers add themselves here as they land, e.g. (env) => registry(env).migrate().
];

/** How many writers one request wakes. */
const PAGE = 8;

export async function setupRoute(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.SETUP_TOKEN) return json({ error: "not found" }, 404);
  const bearer = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  if (!timingSafeEqual(bearer, env.SETUP_TOKEN)) return json({ error: "unauthorized" }, 401);
  if (url.pathname !== "/internal/setup/migrate" || req.method !== "POST") return json({ error: "not found" }, 404);
  let start = 0;
  try {
    const body = (await req.json()) as { next?: unknown } | null;
    if (typeof body?.next === "number" && Number.isInteger(body.next) && body.next >= 0) start = body.next;
  } catch {
    // No body: start at the beginning.
  }
  const migrated: Record<string, number> = {};
  const end = Math.min(start + PAGE, MIGRATORS.length);
  for (let i = start; i < end; i++) Object.assign(migrated, await MIGRATORS[i](env));
  return json({ migrated, next: end < MIGRATORS.length ? end : null });
}
