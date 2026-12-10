import type { Registry } from "./registry";
import type { Repo } from "./repo";
import type { Account } from "./accounts/account";

export interface Env {
  REGISTRY: DurableObjectNamespace<Registry>;
  REPO: DurableObjectNamespace<Repo>;
  ACCOUNT: DurableObjectNamespace<Account>;
  PACKS: R2Bucket;
  /** Bearer token for /acceptance/* (administrator). */
  ACCEPTANCE_TOKEN?: string;
  /** Shared secret between the gateway and the engine. */
  INTERNAL_SECRET?: string;
  /** Where the engine listens locally (a native process). Unused when ENGINE is bound. */
  ENGINE_URL: string;
  /** Production: the engine as a Container, one instance per repository (src/container.ts). */
  ENGINE?: DurableObjectNamespace<import("./container").Engine>;
  /** Identifies this serve run, so its readiness probe can't be answered by another process. */
  RUN_ID?: string;
  /** Origin clients reach the host at (repo URLs are built from it); default: the request's. */
  PUBLIC_ORIGIN?: string;
  /** "1": enforce production's body caps locally (src/limits.ts). */
  STRICT?: string;
  /** "enforce": fail a request past the subrequest budget (src/budget.ts); otherwise only count. */
  SUBREQUEST_BUDGET?: string;
  /** "1": local demo seeding may set the clock (src/devclock.ts). Never set in production. */
  DEV_CLOCK?: string;
  /** CI: where the runner listens locally (a native process, scripts/serve.mjs). Unused when RUNNER is bound. */
  RUNNER_URL?: string;
  /** CI, production: the runner as a Container, one instance per dispatch (src/ci/runner.ts). */
  RUNNER?: DurableObjectNamespace<import("./ci/runner").Runner>;
  /** Secret: keys that sign jobs' GITHUB_TOKENs, JSON [{kid, key (base64, ≥ 32 bytes)}]; the first signs (src/auth/jobtoken.ts). */
  JOB_TOKEN_KEYS?: string;
  /** The web UI Worker (apps/web). Optional so the gateway runs without it. */
  WEB?: Fetcher;
}

export function registry(env: Env) {
  return env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
}

/** A repository's Durable Object, by `owner/name` (any case). */
export function repoStub(env: Env, fullName: string) {
  return env.REPO.get(env.REPO.idFromName(fullName.toLowerCase()));
}

/** An account's Durable Object, by login (any case). */
export function accountStub(env: Env, login: string) {
  return env.ACCOUNT.get(env.ACCOUNT.idFromName(login.toLowerCase()));
}

export { validRepoName } from "./accounts/names";

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  return crypto.subtle.timingSafeEqual(ea, eb);
}

/** The origin repo URLs are built from: PUBLIC_ORIGIN, or the request's own origin. */
export function publicOrigin(env: Env, url: URL): string {
  return env.PUBLIC_ORIGIN?.replace(/\/+$/, "") || url.origin;
}
