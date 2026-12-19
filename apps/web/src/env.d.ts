/// <reference types="astro/client" />

interface ImportMetaEnv {
  /** This instance's source repository, set at build by `pnpm selfhost` (lib/docs/sections.ts). */
  readonly PUBLIC_SOURCE_REPO?: string;
}

declare namespace App {
  interface Locals {
    /** A /docs address with no page, for pages/-/docs-missing.astro. */
    docsMissing?: string;
    /** A save that didn't happen, with its words, for pages/-/kept.astro (lib/kept-words.ts). */
    kept?: import("./lib/kept-words").Kept;
    /** A form's post with words in it: the account they were kept for (`as`), the one that sent it, and whether those differ (middleware.ts). */
    writing?: { as: string | null; account: number | null; another: boolean };
    /** An edit refused because its text changed since, for pages/-/edit-conflict.astro. */
    editConflict?: import("./lib/edit-conflict").EditConflict & {
      /** The page the form posts to. */
      here: string;
      repo: import("./components/RepoHeader.astro").Props;
    };
    /** Set by issues/[n].astro when it hands an issue file's number on to the file's page, which then shows it there. */
    issueByNumber?: boolean;
    session: string | null;
    me: import("./lib/api").Me | null;
    /** The gateway's API: only pending pages use it, and they aren't served (lib/pending-pages.ts). */
    api: import("./lib/api").Api;
    /** auth and repo for this request: bindings, the viewer's seal, web's claims (lib/services/request.ts). */
    services: import("./lib/services/request").Services;
    /** Unread notifications for the header's dot; null when unknown (platform's count isn't there). */
    unread: number | null;
    /** Set when auth's verify still answered a deploy's changeover after its wait (pages/500.astro's updating). */
    changeover?: boolean;
    /** Set when a limit refused the page view (429): seconds to wait (pages/429.astro). */
    retryAfter?: number;
    /**
     * With retryAfter: which limit refused it, so the 429 page says what happened: the signed-in
     * account's page views an hour, or the address's requests a minute (a stranger, or a sign-in).
     */
    limitedBy?: "account" | "address";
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
