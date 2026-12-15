// The web Worker's bindings: a named interface, imported where it's used, so it can't collide
// with the gateway's Env (the backend skill's Environment section).

import type { AssetStore } from "./lib/image-proxy/serve";

/**
 * A service binding as this Worker uses it: a standard Request in, a standard Response out.
 * Web's server half builds its requests with the standard Request and Headers (lib.dom's, which
 * it shares with the islands), and the runtime's objects are those. So the binding is described
 * in those types rather than as workers-types' Fetcher, whose Request and Response are the same
 * runtime objects under other declarations and don't assign to lib.dom's.
 */
export interface Service {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  /** The gateway, whose /api/* is the JSON API (docs/API.md). */
  readonly GatewayService: Service;
  /** The static assets; the runtime serves them before the Worker runs, and no code calls it. */
  readonly ASSETS: Service;
  /** KV `assets`: images and similar assets (the image proxy's cache; system-design.md "Storage"). */
  readonly assets: AssetStore;
  /** The image proxy's HMAC ring, JSON `[{kid, key}]` (lib/image-proxy/sign.ts). Empty: no image is proxied. */
  readonly IMAGE_PROXY_KEYS?: string;
}

// `cloudflare:workers` types its `env` as `Cloudflare.Env`, an interface the workers-types
// module declares empty for each Worker to extend with its own bindings.
declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    interface Env extends WebEnv {}
  }
}

type WebEnv = Env;
