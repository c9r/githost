/// <reference types="astro/client" />

declare namespace Cloudflare {
  interface Env {
    /** The gateway, whose /api/* is the JSON API (docs/API.md). */
    API: Fetcher;
    ASSETS: Fetcher;
  }
}

declare namespace App {
  interface Locals {
    session: string | null;
    me: import("./lib/api").Me | null;
    api: import("./lib/api").Api;
    /** Unread notifications for the header's dot; null when unknown (platform's count isn't there). */
    unread: number | null;
    /** Set when the gateway refused the page view (429): seconds to wait (pages/429.astro). */
    retryAfter?: number;
    /** With retryAfter: the page that was refused, for the 429 page's "Try again". */
    retryPath?: string;
  }
}
