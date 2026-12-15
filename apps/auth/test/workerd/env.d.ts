// The test pool's `env` (cloudflare:test) is the auth Worker's own Env, plus the fakes' names: merged
// into @cloudflare/workers-types' Cloudflare.Env, as repo's tests do.
import type { Env as AuthEnv } from "../../src/cloudflare.ts";

declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    interface Env extends AuthEnv {}
  }
}
