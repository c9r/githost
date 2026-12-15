// The test pool's `env` (cloudflare:workers) is the api Worker's own Env: merged into
// @cloudflare/workers-types' Cloudflare.Env, as mcp's tests do (apps/mcp/test/env.d.ts).
import type { Env as ApiEnv } from "../src/cloudflare.ts";

declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    interface Env extends ApiEnv {}
  }
}
