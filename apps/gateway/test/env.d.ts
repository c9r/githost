// The test pool's `env` (cloudflare:test) is the gateway's own Env. A named import, not
// `extends import("…").Env`, which tsc takes but oxc's parser (oxlint, oxfmt) refuses.
import type { Env as GatewayEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends GatewayEnv {}
  }
}
