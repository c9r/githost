// The post-deploy call for the D1 read copies (src/mirror.ts, docs/selfhost/deploy.md). Reads never wake a
// writer DO, so after a deploy or an upgrade something must: each writer's sync() applies its D1
// migrations, drains one bounded flush of its outbox and reports its status. The caller repeats
// until `pending` is 0. Three doors, one handler: POST /api/admin/mirror/sync (a site administrator,
// a deploy by hand), POST /internal/mirror/sync (INTERNAL_SECRET; scripts/serve.ts, where /internal
// is on loopback) and POST /-/setup/migrate (pnpm selfhost's SETUP_TOKEN; src/setup/migrate.ts).
// Subrequests: one DO call per writer (a fixed list: the Registry, since v0.2.0 deleted the Index).

import { type Env, json, registry } from "./env";

export async function mirrorSync(env: Env): Promise<Response> {
  const accounts = await registry(env).sync();
  const status = { accounts };
  return json({
    ...status,
    pending: Object.values(status).reduce((n, s) => n + s.pending, 0),
  });
}
