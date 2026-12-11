// The post-deploy call for the D1 read copies (src/mirror.ts, docs/DEPLOY.md). Reads never wake a
// writer DO, so after a deploy or an upgrade something must: each writer's sync() applies its D1
// migrations, drains one bounded flush of its outbox and reports its status. The caller repeats
// until `pending` is 0. Two doors, one handler: POST /api/admin/mirror/sync (a site administrator,
// production's deploy step and `pnpm selfhost`) and POST /internal/mirror/sync (INTERNAL_SECRET;
// scripts/serve.mjs, where /internal is on loopback).
// Subrequests: one DO call per writer (a fixed list).

import { type Env, indexStub, json, registry } from "./env";

export async function mirrorSync(env: Env): Promise<Response> {
  const [accounts, index] = await Promise.all([registry(env).sync(), indexStub(env).sync()]);
  const status = { accounts, index };
  return json({ ...status, pending: Object.values(status).reduce((n, s) => n + s.pending, 0) });
}
