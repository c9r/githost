// The post-deploy call for the directory's D1 database (src/d1-schema.ts, docs/selfhost/deploy.md):
// it brings the schema up to this code's files. Production's deploy has already applied them with
// wrangler (`migrations_dir`), so there it only confirms; local serve and `pnpm selfhost` rely on
// it. Three doors, one handler: POST /api/admin/mirror/sync (a site administrator, a deploy by
// hand), POST /internal/mirror/sync (INTERNAL_SECRET; scripts/serve.ts, where /internal is on
// loopback) and POST /-/setup/migrate (pnpm selfhost's SETUP_TOKEN; src/setup/migrate.ts). The
// answer keeps the shape callers repeat on (`pending` reaches 0); since the directory is D1 itself
// there's no copy to fill, and one call is always enough.
// Subrequests: applyD1's three.

import { applyD1, d1Expected } from "./d1-schema";
import { type Env, json } from "./env";

export async function mirrorSync(env: Env): Promise<Response> {
  const applied = await applyD1(env.DB_ACCOUNTS, "accounts");
  const status = {
    accounts: { pending: 0, applied, expected: d1Expected("accounts") },
  };
  return json({ ...status, pending: 0 });
}
