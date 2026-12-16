// Would Cloudflare refuse an upload partway through the deploy, because of the Durable Object
// classes a release adds or drops? The Workers upload one at a time, so for a while some run the
// new release and some the old, and Cloudflare checks each upload against what is live at that
// moment. A refusal there leaves the instance on two releases. Our suites never deploy over an old
// release, so they can't catch this. Instead the plan and the deploy read what is live and walk the
// upload order before anything is uploaded.
//
// What Cloudflare refuses, Worker by Worker as each one uploads:
// - It drops a class it exported before without declaring a tombstone for it. The error is
//   "orphaned_provisioned_namespace … neither in code nor in exports … declare a deleted tombstone".
// - It drops or retires a class that a live Worker still binds. The error is "still bound by other
//   Worker(s)". A class leaves in two releases: first nothing binds it, then its tombstone.
// - It binds another Worker's class that that Worker doesn't export yet. The order uploads the
//   Workers a Worker calls before it, so this happens only when a class moves between Workers.
//
// readLive reads one side through `cf` (two calls per Worker), and builtShape reads the other from
// the build. The rest is pure.
import { isNotFound, jsonOf, said, type CfResult } from "./cf.ts";

/** One Durable Object binding: the Worker that exports the class, and the class. */
export interface ClassBinding {
  worker: string;
  cls: string;
}

/** What a Worker exports and binds, as far as Durable Object classes go. */
export interface Shape {
  /** The classes it exports. */
  classes: Set<string>;
  /**
   * The classes it retires with a tombstone: an export `{ type: "durable-object", state: "deleted" }`
   * (@cloudflare/config's DurableObjectDeletedExportSchema), or "renamed" or "transferred".
   */
  retired: Set<string>;
  /** The classes it binds, its own included. */
  binds: ClassBinding[];
}

/** One export, as the build writes it and Cloudflare lists it. */
export interface Export {
  type?: string;
  /** Absent on a live class; "deleted" or "transferred" on a tombstone. */
  state?: string;
}

/** A live class, and not a tombstone. */
const isClass = (e: Export): boolean =>
  e.type === "durable-object" &&
  (e.state === undefined || e.state === "active");

/** A live version as `cf workers versions get` prints it (fields we read). */
export interface LiveVersion {
  exports?: Record<string, Export>;
  bindings?: {
    type: string;
    /** The binding's name (`env.<name>`). */
    name?: string;
    /** A plain_text binding's value (a var); a secret_text one shows its name only. */
    text?: string;
    class_name?: string;
    script_name?: string;
  }[];
}

/** A Worker's live shape, from the versions it serves (more than one while a rollout is split). */
export function liveShape(worker: string, versions: LiveVersion[]): Shape {
  const s: Shape = { classes: new Set(), retired: new Set(), binds: [] };
  for (const v of versions) {
    for (const [name, e] of Object.entries(v.exports ?? {}))
      if (isClass(e)) s.classes.add(name);
    for (const b of v.bindings ?? []) {
      if (b.type !== "durable_object_namespace" || b.class_name === undefined)
        continue;
      const owner = b.script_name ?? worker;
      // A version uploaded before Cloudflare listed exports shows its own classes only as bindings.
      if (owner === worker) s.classes.add(b.class_name);
      s.binds.push({ worker: owner, cls: b.class_name });
    }
  }
  return s;
}

/**
 * What `worker` serves now, from its newest deployment's versions. Undefined when it isn't
 * deployed. Throws when Cloudflare can't say.
 */
export async function readLive(
  run: (args: string[]) => Promise<CfResult>,
  worker: string,
): Promise<Shape | undefined> {
  const versions = await readLiveVersions(run, worker);
  return versions === undefined ? undefined : liveShape(worker, versions);
}

/**
 * The versions `worker`'s newest deployment serves (more than one while a rollout is split), as
 * `cf` prints them: their exports and bindings, vars with their values and secrets by name.
 * Undefined when it isn't deployed. Throws when Cloudflare can't say.
 */
export async function readLiveVersions(
  run: (args: string[]) => Promise<CfResult>,
  worker: string,
): Promise<LiveVersion[] | undefined> {
  const r = await run(["workers", "deployments", "list", "--worker", worker]);
  if (isNotFound(r)) return undefined;
  if (r.code !== 0)
    throw new Error(`${worker}'s deployments: ${said(r).trim()}`);
  const newest = jsonOf<{
    deployments?: { versions: { version_id: string }[] }[];
  }>(r, `${worker}'s deployments`).deployments?.[0];
  if (newest === undefined) return undefined;
  const versions: LiveVersion[] = [];
  for (const { version_id } of newest.versions) {
    const v = await run([
      "workers",
      "versions",
      "get",
      version_id,
      "--worker",
      worker,
    ]);
    if (v.code !== 0)
      throw new Error(`${worker}'s version ${version_id}: ${said(v).trim()}`);
    versions.push(jsonOf<LiveVersion>(v, `${worker}'s version ${version_id}`));
  }
  return versions;
}

/** A built Worker's config (`.cloudflare/output/v1/workers/default/worker.config.json`, fields we read). */
export interface BuiltConfig {
  exports?: Record<string, Export>;
  env?: Record<
    string,
    { type?: string; worker?: string; exportName?: string } | undefined
  >;
}

/** What a built Worker will export and bind once uploaded. */
export function builtShape(worker: string, c: BuiltConfig): Shape {
  const s: Shape = { classes: new Set(), retired: new Set(), binds: [] };
  for (const [name, e] of Object.entries(c.exports ?? {})) {
    if (isClass(e)) s.classes.add(name);
    else if (e.type === "durable-object") s.retired.add(name);
  }
  for (const b of Object.values(c.env ?? {}))
    if (b?.type === "durable-object" && b.exportName !== undefined)
      s.binds.push({ worker: b.worker ?? worker, cls: b.exportName });
  return s;
}

/**
 * Walk the uploads in order, from what is live, and say each one Cloudflare would refuse. `live`
 * leaves out a Worker that isn't deployed yet. Empty when every upload would go through.
 */
export function uploadProblems(
  order: readonly string[],
  live: ReadonlyMap<string, Shape>,
  planned: ReadonlyMap<string, Shape>,
): string[] {
  const now = new Map(live);
  const problems: string[] = [];
  for (const w of order) {
    const next = planned.get(w);
    if (next === undefined) continue;
    const before = now.get(w);
    for (const cls of before?.classes ?? []) {
      if (next.classes.has(cls)) continue;
      const binders = [...now]
        .filter(
          ([x, s]) =>
            x !== w && s.binds.some((b) => b.worker === w && b.cls === cls),
        )
        .map(([x]) => x);
      if (binders.length > 0)
        problems.push(
          `${w} drops the Durable Object class ${cls}, but ${binders.join(", ")} still bind${binders.length === 1 ? "s" : ""} it when ${w} uploads. Cloudflare refuses that upload and leaves the instance on two releases. Keep exporting ${cls} for one more release, and retire it once nothing binds it.`,
        );
      else if (!next.retired.has(cls))
        problems.push(
          `${w} drops the Durable Object class ${cls} without a tombstone. Cloudflare refuses that upload and leaves the instance on two releases. Declare ${cls} deleted in ${w}'s exports, or keep exporting it.`,
        );
    }
    for (const b of next.binds) {
      if (b.worker === w) continue;
      const target = now.get(b.worker);
      if (target === undefined || !target.classes.has(b.cls))
        problems.push(
          `${w} binds ${b.worker}'s Durable Object class ${b.cls}, which ${b.worker} doesn't export yet when ${w} uploads. Cloudflare refuses that upload. Upload ${b.worker} first, or export ${b.cls} from it a release earlier.`,
        );
    }
    now.set(w, next);
  }
  return problems;
}
