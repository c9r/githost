// What every area's functions take (program design/api.md, `@githost/rest`): the typed clients'
// access objects, each carrying the caller's seal for its Worker, the directory's read handle and
// the origin. No request, no Env and no binding by name: api, web and mcp each build one per
// request from their own bindings, and tests build one from fakes.

import type { AccountAccess } from "@githost/auth/client";
import type { Reads } from "@githost/directory/read";
import type { DomainAccess as InboxAccess } from "@githost/repo/inbox";
import type { CollabAccess } from "@githost/repo/issues-client";
import type { SurfaceAccess as CodeAccess } from "@githost/repo/packs";
import type { Access as ReadsAccess } from "@githost/repo/reads";
import type { Ref as RepoRef, View as RepoView } from "@githost/repo/repo";
import type { DomainAccess as TenantAccess } from "@githost/repo/tenant";

/** The Repo object's `GET /` (repo-domain.ts routeRoot), until Repo has a client file of its own. */
export interface RepoPort {
  get(ref: RepoRef): Promise<RepoView>;
}

/**
 * Who is asking, as the front verified it; undefined for an anonymous caller. Only the id: site
 * administration is authority, read from the caller's Account row on each call (system-design.md,
 * the claims section), so a front holds no copy of it to pass here. What an administrator may see
 * beyond others is the Domain's to decide, from its rows, or auth's admin check, counted in a bound.
 */
export interface Viewer {
  readonly accountId: number;
  /** An owned agent's owner; null or absent for a person. */
  readonly ownerId?: number | null;
}

/**
 * The account a caller's own new repositories go under: an owned agent owns none, so it creates
 * in its owner's account (main's createUserRepo, users-and-agents-2026-12-13.md).
 */
export const homeOf = (v: Viewer): number => v.ownerId ?? v.accountId;

export interface Deps {
  /** The public origin every URL in an answer starts with (`https://host`). */
  readonly origin: string;
  /** The request's reads of the `directory` database. */
  readonly directory: Reads;
  /** Account objects (auth), with the caller's principal seal for auth. */
  readonly auth: AccountAccess;
  /** Tenant objects (repo), with the caller's principal seal for repo. */
  readonly tenant: TenantAccess;
  /** repo's merged reads (service scope), with the front's service claims on the caller's seal. */
  readonly reads: ReadsAccess;
  readonly repo: RepoPort;
  /** Repo objects (issues, pull requests), with the caller's principal seal for repo. */
  readonly collab: CollabAccess;
  /**
   * repo's code reads (RepoService `/code/:action`, one subrequest each) on a `code` service claim
   * on the caller's seal: built when a function first asks, so a request that reads no code signs
   * no claim for it.
   */
  readonly code: () => Promise<CodeAccess>;
  /** Inbox objects (repo), with the caller's principal seal for repo: only the caller's own is called. */
  readonly inbox: InboxAccess;
  /** The account asking; undefined for a stranger and for a CI job's token, which is no account. */
  readonly viewer: Viewer | undefined;
  /** The caller is a running CI job's token (GITHUB_TOKEN): only its repository takes its seal. */
  readonly job?: boolean | undefined;
}
