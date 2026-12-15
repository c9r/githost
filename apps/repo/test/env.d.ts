// The test pool's `env` (cloudflare:test) is the repo Worker's own Env: merged into
// @cloudflare/workers-types' Cloudflare.Env, as the gateway's tests do (apps/gateway/test/env.d.ts),
// with test/vitest-globals.d.ts making the pool's names global for cloudflare:test.
import type { Env as RepoEnv } from "../src/cloudflare.ts";

declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    interface Env extends RepoEnv {}
  }
}
