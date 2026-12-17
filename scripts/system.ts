// The split system for one Miniflare (program system-design.md; design/worker-config.md): every
// Worker in config/workers.ts built as `cf build --mode local`, and each one's secrets and vars
// for this run. serve (scripts/serve-system.ts) starts what this returns with startWorkers
// (scripts/workers.ts), web first, on $PORT: web takes what no Worker's local routes take
// (config/workers.ts localRoutes: auth's apex paths, api's and mcp's), as the instance's host does.
//
// Each Worker gets exactly what its resources.ts declares, no more: its own SERVICE_KEYS, the
// shared rings it holds (design/secrets.md), every verifier's public keys, and serve's own values
// for vars it declares. An override for something a Worker doesn't declare is refused, naming it,
// so the Workers' configs stay the one statement of what each holds.
import { join } from "node:path";
import { RESOURCES } from "../config/all-resources.ts";
import { cfBuild } from "../config/cf-build.ts";
import { keyFor, makeKeys, type KeySet } from "../config/keys.ts";
import { localRoutes, PENDING, WORKERS, type Role } from "../config/workers.ts";
import type { Miniflare } from "miniflare";
import { applyD1Migrations } from "./d1-migrations.ts";
import type { Project } from "./workers.ts";

const ROOT = join(import.meta.dirname, "..");

/** The Workers the system serve runs: config/workers.ts, less the pending ones, web first. */
export function systemRoles(): Role[] {
  const roles = WORKERS.map((w) => w.role).filter((r) => !PENDING.has(r));
  return [
    ...roles.filter((r) => r === "web"),
    ...roles.filter((r) => r !== "web"),
  ];
}

/**
 * Build every system Worker's local Build Output, one after another. Hold the checkout's build
 * lock (scripts/build.ts `lock`) around it: web's Astro build writes one dist per checkout.
 */
export function buildSystem(roles: readonly Role[] = systemRoles()): void {
  for (const r of roles) {
    const w = WORKERS.find((x) => x.role === r);
    if (w === undefined) throw new Error(`no Worker ${r}`);
    cfBuild(r, join(ROOT, w.dir), "local");
  }
}

/**
 * Migrate each D1 a system Worker owns, as a deploy migrates it: a local D1 starts empty. Calls
 * `onApplied` with what each database applied, if anything.
 */
export async function migrateSystem(
  mf: Miniflare,
  onApplied: (what: string) => void = () => {},
): Promise<void> {
  for (const role of systemRoles()) {
    const dir = WORKERS.find((w) => w.role === role)?.dir ?? "";
    for (const d of RESOURCES[role]("local").d1) {
      const db = await mf.getD1Database(d.binding, `githost-${role}`);
      const applied = await applyD1Migrations(
        db,
        join(ROOT, dir, d.migrationsDir),
      );
      if (applied.length > 0)
        onApplied(`${role}'s ${d.binding}: applied ${applied.join(", ")}`);
    }
  }
}

export interface SystemOptions {
  /** Where the Workers' Build Outputs are (scripts/prebuild.ts's directory); the checkout when absent. */
  readonly from?: string | undefined;
  /** The acceptance interface's admin token (api's ACCEPTANCE_TOKEN); "" refuses every call. */
  readonly acceptanceToken: string;
  /** This run's key material; fresh when absent. */
  readonly keys?: KeySet | undefined;
  /** serve's own values, by Worker, for secrets or vars that Worker declares (ENGINE_URL, ports). */
  readonly vars?:
    | Partial<Record<Role, Readonly<Record<string, string>>>>
    | undefined;
}

/** One Worker's secrets and vars for this run: what its resources.ts declares, filled in. */
export function textFor(
  role: Role,
  keys: KeySet,
  o: SystemOptions,
): Record<string, string> {
  const r = RESOURCES[role]("local");
  const out: Record<string, string> = {};
  for (const name of r.secrets)
    out[name] =
      name === "ACCEPTANCE_TOKEN"
        ? o.acceptanceToken
        : (keyFor(keys, role, name) ?? "");
  for (const name of Object.keys(r.vars)) {
    const k = keyFor(keys, role, name);
    if (k !== undefined) out[name] = k;
  }
  for (const [name, value] of Object.entries(o.vars?.[role] ?? {})) {
    if (!(name in r.vars) && !r.secrets.includes(name))
      throw new Error(
        `serve sets ${name} on ${role}, which apps/${role}/resources.ts doesn't declare`,
      );
    out[name] = value;
  }
  return out;
}

/**
 * The system's Projects for startWorkers, web first: each Worker's Build Output, its text, and its
 * routes on the one local host.
 */
export function systemProjects(o: SystemOptions): Project[] {
  const keys = o.keys ?? makeKeys();
  return systemRoles().map((role) => {
    const w = WORKERS.find((x) => x.role === role);
    if (w === undefined) throw new Error(`no Worker ${role}`);
    return {
      dir: join(o.from ?? ROOT, w.dir),
      text: textFor(role, keys, o),
      routes: localRoutes(w),
    };
  });
}
