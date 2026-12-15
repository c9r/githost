// One instance, as every Worker's cloudflare.config.ts reads it. `pnpm selfhost` resolves everything
// an instance differs in: each Worker's name, hostname and vars, and its resources with their
// names prefixed, D1 and KV ids set and container images pinned by digest. It writes the
// result as JSON and points GITHOST_INSTANCE at the file for `cf build` and `cf deploy`. Without
// GITHOST_INSTANCE, each config is its local self (serve, tests, `cf dev`).
//
// The configs map this data to bindings and do no resolving of their own, so selfhost is the
// one place an instance's names and ids are decided. The file is gitignored and holds no secrets:
// only the names of the secrets to declare.
//
// Node built-ins only, and a type import: the configs load this module in Node, before any build.
import { readFileSync } from "node:fs";
import type { GatewayResources } from "../../apps/gateway/resources.ts";
import type { WorkerInstance } from "../../config/resources.ts";
import type { Role } from "../../config/workers.ts";

/** The environment variable that names the instance file. */
export const INSTANCE_ENV = "GITHOST_INSTANCE";

/** What one instance deploys. */
export interface Instance {
  /** The instance's hostname: the router's custom domain; api and mcp answer under it. */
  host: string;
  /**
   * Whether push hooks run: the Worker Loader, whose Dynamic Workers bill per use, is bound only
   * when this isn't false (githost.config.jsonc "hooks"; on by default).
   */
  hooks?: boolean | undefined;
  /** Every Worker (config/workers.ts), by role, as its own config reads it. */
  workers?: Partial<Record<Role, WorkerInstance>> | undefined;
  /**
   * The gateway's, until the split replaces it (apps/gateway/cloudflare.config.ts reads these).
   * `pnpm selfhost` deploys the split's Workers and never sets them.
   */
  gateway?: string | undefined;
  web?: string | undefined;
  vars?: Record<string, string> | undefined;
  withWeb?: boolean | undefined;
  resources?: GatewayResources | undefined;
}

/** The instance GITHOST_INSTANCE names, or undefined when it's unset or empty (a local build). */
export function readInstance(
  env: Record<string, string | undefined> = process.env,
): Instance | undefined {
  const path = env[INSTANCE_ENV];
  if (path === undefined || path === "") return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as Instance;
}
