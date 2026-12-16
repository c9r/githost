// `pnpm selfhost --keep-live`: a deploy over a live instance that takes what only the operator's
// secrets folder holds from the instance itself, so a deploy can run where that folder isn't: a
// container with a scoped deploy token, say. From each live Worker's current version it reads
//
//   - its plain vars (the key set's public halves, the sign-in providers' settings, the config's
//     vars): carried over as they are;
//   - its secrets' names: declared again and never given, so Cloudflare keeps each value it has;
//   - its Container images, by key: kept with `--keep-images`, so a deploy changes Workers only.
//
// What it can't carry is what the live instance doesn't have yet: a key or secret this commit adds.
// That's refused by name, and needs a deploy from the secrets folder. Nothing here reads, prints or
// keeps a secret's value; Cloudflare never returns one.
import { said, type CfResult } from "./cf.ts";

/** One binding of a version, as `cf workers versions get` lists it. */
export interface LiveBinding {
  type: string;
  name: string;
  text?: string | undefined;
  queue_name?: string | undefined;
  namespace_id?: string | undefined;
}

/** A version's Container application, as Cloudflare lists it: each image by its key. */
export interface LiveContainer {
  class_name: string;
  name: string;
  images?: Record<string, string> | undefined;
}

/** What a live Worker's current version carries that a deploy can keep. */
export interface Live {
  worker: string;
  /** Its plain-text vars, by name. */
  vars: Record<string, string>;
  /** Its secrets' names. */
  secrets: Set<string>;
  /** Its Container images, by key, pinned by digest. */
  images: Record<string, string>;
  /** The queues it sends to, by name: each one exists. */
  queues: Set<string>;
  /** Its rate limiters' namespaces, by binding. */
  limiters: Record<string, string>;
}

/** The version a Worker serves wholly, or why there's none to keep. */
export async function readLiveVersion(
  run: (args: string[]) => Promise<CfResult>,
  worker: string,
): Promise<Live | string> {
  const list = await run([
    "workers",
    "deployments",
    "list",
    "--worker",
    worker,
  ]);
  if (list.code !== 0)
    return `${worker} isn't live: ${
      said(list)
        .split("\n")
        .find((l) => l.includes("[")) ?? "its deployments can't be read"
    }`;
  const deployments = (
    JSON.parse(list.stdout) as {
      deployments?: {
        versions: { version_id: string; percentage: number }[];
      }[];
    }
  ).deployments;
  const newest = deployments?.[0];
  if (newest === undefined) return `${worker} has no deployment`;
  if (newest.versions.length !== 1)
    return `${worker} serves ${newest.versions.length} versions at once; deploy wholly from the secrets folder first`;
  const id = newest.versions[0]!.version_id;
  const got = await run(["workers", "versions", "get", id, "--worker", worker]);
  if (got.code !== 0) return `${worker}'s version ${id} can't be read`;
  const v = JSON.parse(got.stdout) as {
    bindings?: LiveBinding[] | undefined;
    containers?: LiveContainer[] | undefined;
  };
  return liveOf(worker, v.bindings ?? [], v.containers ?? []);
}

/** A live version's keepable parts, from its bindings and Containers. */
export function liveOf(
  worker: string,
  bindings: LiveBinding[],
  containers: LiveContainer[],
): Live {
  const live: Live = {
    worker,
    vars: {},
    secrets: new Set(),
    images: {},
    queues: new Set(),
    limiters: {},
  };
  for (const b of bindings) {
    if (b.type === "plain_text" && b.text !== undefined)
      live.vars[b.name] = b.text;
    else if (b.type === "secret_text") live.secrets.add(b.name);
    else if (b.type === "queue" && b.queue_name !== undefined)
      live.queues.add(b.queue_name);
    else if (b.type === "ratelimit" && b.namespace_id !== undefined)
      live.limiters[b.name] = b.namespace_id;
  }
  for (const c of containers)
    for (const [key, ref] of Object.entries(c.images ?? {}))
      live.images[key] = ref;
  return live;
}

/**
 * The secrets a Worker declares on this deploy: those it declares in production that it has live.
 * Declared and not given, Cloudflare keeps the value. One it declares and doesn't have is left out,
 * and the deploy's own check (secretProblems) refuses it if it's required.
 */
export function keptSecrets(declared: readonly string[], live: Live): string[] {
  return declared.filter((s) => live.secrets.has(s));
}
