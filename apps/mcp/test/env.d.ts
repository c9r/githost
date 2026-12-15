// The test pool's `env` (cloudflare:workers) is the mcp Worker's own Env: merged into
// @cloudflare/workers-types' Cloudflare.Env, as repo's tests do (apps/repo/test/env.d.ts).
import type { Env as McpEnv } from "../src/cloudflare.ts";

declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    interface Env extends McpEnv {}
  }
}
