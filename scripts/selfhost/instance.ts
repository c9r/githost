// One instance, as both Workers' cloudflare.config.ts read it. `pnpm selfhost` resolves everything
// an instance differs in: its Worker names, its hostname and vars, and the gateway's resources
// with their names prefixed, D1 ids set and container images pinned by digest. It writes the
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
  /** The gateway Worker's name, `<prefix>-gateway`. */
  gateway: string;
  /** The web Worker's name, `<prefix>-web`, which the gateway binds as WebService. */
  web: string;
  /** The one hostname it answers on, a custom domain of the gateway. No workers.dev, no previews. */
  host: string;
  /** The gateway's plain-text vars: PUBLIC_ORIGIN, the sign-in providers' ids, VAPID_SUBJECT. */
  vars: Record<string, string>;
  /**
   * False on an instance's first deploy only, before the web Worker exists to be bound: the
   * gateway deploys without WebService, then the web Worker, then the gateway with it.
   */
  withWeb: boolean;
  /**
   * Whether push hooks run: the Worker Loader, whose Dynamic Workers bill per use, is bound only
   * when this isn't false (githost.config.jsonc "hooks"; on by default).
   */
  hooks?: boolean | undefined;
  /** The gateway's resources, resolved for this instance, secrets included (names only). */
  resources: GatewayResources;
  /**
   * The split's Workers, by role (config/workers.ts), each as its own config reads it. Absent
   * until selfhost deploys the split; a role absent here builds as its local self.
   */
  workers?: Partial<Record<Role, WorkerInstance>> | undefined;
}

/** The instance GITHOST_INSTANCE names, or undefined when it's unset or empty (a local build). */
export function readInstance(
  env: Record<string, string | undefined> = process.env,
): Instance | undefined {
  const path = env[INSTANCE_ENV];
  if (path === undefined || path === "") return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as Instance;
}
