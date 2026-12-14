// The test pool's `env` (cloudflare:test, and cloudflare:workers' `env`) is the gateway's own Env.
// Both are typed `Cloudflare.Env` from @cloudflare/workers-types, whose documented way to give it
// fields is to merge into that interface; with no ambient Workers types, that's an augmentation of
// the package's namespace, which test/vitest-globals.d.ts makes global for cloudflare:test.
// A named import, not `extends import("…").Env`, which tsc takes but oxc's parser refuses.
import type { Env as GatewayEnv } from "../src/env";

declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    interface Env extends GatewayEnv {}
  }
}
