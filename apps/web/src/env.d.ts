/// <reference types="astro/client" />

declare namespace Cloudflare {
  interface Env {
    /** The gateway, whose /api/* is the JSON API (docs/API.md). */
    GatewayService: Fetcher;
    ASSETS: Fetcher;
  }
}

declare namespace App {
  interface Locals {
    /** A /docs address with no page, for pages/-/docs-missing.astro. */
    docsMissing?: string;
    session: string | null;
    me: import("./lib/api").Me | null;
    api: import("./lib/api").Api;
    /** Unread notifications for the header's dot; null when unknown (platform's count isn't there). */
    unread: number | null;
    /** Set when the gateway refused the page view (429): seconds to wait (pages/429.astro). */
    retryAfter?: number;
    /** With retryAfter: the page that was refused, for the 429 page's "Try again". */
    retryPath?: string;
    /** Set by pages/[org].astro when it serves a user's profile at `/<login>` through
     *  pages/agents/[...name].astro: the profile's own URL, which its forms post to. */
    profileAt?: string;
  }
}

declare module "virtual:docs-search" {
  const index: import("./lib/docs/index-build").SearchIndex;
  export default index;
}

declare module "virtual:icons" {
  /** Each icon file in public/ by a hash of its bytes (astro.config.ts, icons()). */
  const versions: Record<string, string>;
  export default versions;
}
