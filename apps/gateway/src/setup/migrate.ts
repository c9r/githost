import { type Env, json, timingSafeEqual } from "../env";
import { mirrorSync } from "../mirror-sync";

/**
 * `POST /-/setup/migrate`: `pnpm selfhost` calls it right after deploying, until its answer's
 * `pending` is 0, before it reports success. It is the D1 sync (src/mirror-sync.ts) behind a third
 * door: reads never wake a writer DO, so after a deploy something must, to apply its D1 migrations
 * and fill its read copy one bounded batch at a time. The other doors are
 * POST /api/admin/mirror/sync (a site administrator) and /internal/mirror/sync (serve, loopback).
 * This one exists because `pnpm selfhost` has no administrator: on a first deploy there is none.
 *
 * It answers only to `SETUP_TOKEN`, a secret the command generates afresh on every run and
 * uploads with the deploy, shaped `<expires at, ms since the epoch>.<64 hex>`: good for this route
 * only, and only for 30 minutes after the run made it, though the secret itself stays until the
 * next run. Anything else, including no SETUP_TOKEN, a wrong token or an expired one, gets the
 * same 404, so the route says nothing about itself.
 *
 * Subrequests: mirrorSync's, one DO call per writer (a fixed list).
 */
export async function setupRoute(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const notFound = () => json({ error: "not found" }, 404);
  // No token, or an empty one, is no door (as ACCEPTANCE_TOKEN): never a token that matches "".
  const token = env.SETUP_TOKEN ?? "";
  if (token === "") return notFound();
  const bearer =
    /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  if (!timingSafeEqual(bearer, token)) return notFound();
  // After the compare, so the expiry check can't tell anyone anything about the token.
  const expires = Number(/^(\d+)\./.exec(token)?.[1]);
  if (!Number.isFinite(expires) || Date.now() > expires) return notFound();
  if (url.pathname !== "/-/setup/migrate" || req.method !== "POST")
    return notFound();
  return mirrorSync(env);
}
