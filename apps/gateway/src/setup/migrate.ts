import { type Env, json, timingSafeEqual } from "../env";

/**
 * `POST /-/setup/migrate`: `pnpm selfhost` calls it right after deploying, so every store's
 * schema is current before the command reports success. Workers read D1 directly, and a writer
 * that applies its migrations only when it next wakes might stay asleep for hours after a deploy.
 *
 * It answers only to `SETUP_TOKEN`, a secret the command generates afresh on every run and
 * uploads with the deploy, shaped `<expires at, ms since the epoch>.<64 hex>`: good for these
 * routes only, and only for 30 minutes after the run made it, though the secret itself stays
 * until the next run. Anything else, including no SETUP_TOKEN, a wrong token or an expired one,
 * gets the same 404, so the route says nothing about itself.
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
  const notFound = () => json({ error: "not found" }, 404);
  if (!env.SETUP_TOKEN) return notFound();
  const bearer = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  if (!timingSafeEqual(bearer, env.SETUP_TOKEN)) return notFound();
  // After the compare, so the expiry check can't tell anyone anything about the token.
  const expires = Number(/^(\d+)\./.exec(env.SETUP_TOKEN)?.[1]);
  if (!Number.isFinite(expires) || Date.now() > expires) return notFound();
  if (url.pathname !== "/-/setup/migrate" || req.method !== "POST") return notFound();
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
