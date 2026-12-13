// The one place tests raise rate limits (docs/api/rate-limits.md "Rate limits"): checks that write in bulk as
// one account (the subrequest audits' worst cases: 100 org members, 100 agents, 100 comments)
// would trip the secondary limit (80 writes a minute), as they would on GitHub. They lift that
// account's caps through the site administrator's form, PATCH /api/v3/admin/users/:login/rate_limit,
// never with a serve-wide override, so every other account runs on the defaults, and
// tests/api/limits.ts exercises them.
import type { Call } from "./types.ts";

export const UNTHROTTLED = {
  core: 1_000_000,
  graphql: 1_000_000,
  writes_per_minute: 1_000_000,
  writes_per_hour: 1_000_000,
};

/** Lift `logins`' caps; `call(method, path, opts)` sends as the administrator by default. */
export async function unthrottle(call: Call, ...logins: string[]) {
  for (const login of logins) {
    const r = await call(
      "PATCH",
      `/api/v3/admin/users/${encodeURIComponent(login)}/rate_limit`,
      { body: { rate_limit: UNTHROTTLED } },
    );
    if (r.status !== 200)
      throw new Error(`unthrottle ${login}: ${r.status} ${r.text ?? ""}`);
  }
}
