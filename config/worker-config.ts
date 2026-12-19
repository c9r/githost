// One Worker's cloudflare.config.ts, built from data: its entry in config/workers.ts (what it
// defines and binds), its own resources.ts, and, for a deploy, its entry in the instance file
// (GITHOST_INSTANCE, scripts/selfhost/instance.ts). Every Worker's config is the same function of
// those, so they can't drift apart in shape, and `pnpm check:workers` reads what each produced.
//
// Each apps/<role>/cloudflare.config.ts is three lines:
//   export default defineConfig(({ mode }) => workerConfig("repo", entrypoint, mode));
import {
  bindings,
  defineContainer,
  exports,
  triggers,
  type ContainerDefinition,
  type WorkerConfig,
} from "cf/config";
import { readInstance, type Instance } from "../scripts/selfhost/instance.ts";
import { RESOURCES } from "./all-resources.ts";
import {
  subrequestLimit,
  type ContainerResource,
  type WorkerResources,
} from "./resources.ts";
import {
  edgesIn,
  serviceBinding,
  COMMIT_VAR,
  VERSION_BINDING,
  WORKERS,
  workerSpec,
  type Mode,
  type Role,
} from "./workers.ts";

/** What a Worker's cloudflare.config.ts default-exports through defineConfig. */
export interface BuiltConfig {
  readonly worker: WorkerConfig;
  readonly containers: ContainerDefinition[];
}

/** A Worker's bindings, by name, as cf's WorkerConfig takes them. */
type WorkerEnv = NonNullable<WorkerConfig["env"]>;

/** The date every Worker runs at: one, so no two Workers differ in runtime behavior. */
export const COMPATIBILITY_DATE = "2026-12-01";

/** A Worker's deployed name: the instance's, or `githost-<role>` locally. */
export function workerName(role: Role, instance: Instance | undefined): string {
  return instance?.workers?.[role]?.name ?? `githost-${role}`;
}

/** The var naming mcp's origin: its resource is `<MCP_ORIGIN>/mcp`. */
export const MCP_ORIGIN = "MCP_ORIGIN";

/**
 * mcp's origin in an instance, for every Worker that declares MCP_ORIGIN: mcp serves the protected
 * resource `<origin>/mcp`, auth grants connector tokens for exactly that resource, and api sends
 * runners' sessions there, so all read it from one setting, the instance's own host, where mcp takes
 * /mcp by an apex route. A var can't set it, or they could name different resources.
 */
export function mcpOriginOf(
  role: Role,
  instance: Instance | undefined,
): string {
  if (instance?.workers?.[role]?.vars?.[MCP_ORIGIN] !== undefined)
    throw new Error(
      `${role}: MCP_ORIGIN comes from the instance's host, the one setting every Worker shares; remove it from ${role}'s vars`,
    );
  if (instance === undefined || instance.host === "")
    throw new Error(
      `${role}: MCP_ORIGIN is the instance's host, and it has none`,
    );
  return `https://${instance.host}`;
}

/** The var naming every host the instance answers on, comma-separated: keys refuse them (keys-ops requireElsewhere). */
export const OWN_HOSTS = "OWN_HOSTS";

/**
 * Every hostname this instance answers on: its own host, each public Worker's host, and `www.` of each one a
 * Worker holds with `www`. A key saved for any of them would be sent into githost itself, as whoever's key it
 * is, past what the door records; so a Worker declaring OWN_HOSTS gets the set from here, never from a var, and
 * config's check holds every public Worker's host to it.
 */
export function ownHostsOf(role: Role, instance: Instance | undefined): string {
  if (instance?.workers?.[role]?.vars?.[OWN_HOSTS] !== undefined)
    throw new Error(
      `${role}: OWN_HOSTS comes from the instance's hosts; remove it from ${role}'s vars`,
    );
  if (instance === undefined || instance.host === "")
    throw new Error(
      `${role}: OWN_HOSTS is the instance's hosts, and it has none`,
    );
  const hosts = new Set<string>([instance.host]);
  for (const w of WORKERS) {
    const host = instance.workers?.[w.role]?.host;
    if (host !== undefined && host !== "") hosts.add(host);
    if (w.www === true) hosts.add("www." + (host ?? instance.host));
  }
  return [...hosts].sort().join(",");
}

/** A Worker's resources in `mode`: the instance's, resolved by selfhost, or its own. */
export function resourcesOf(
  role: Role,
  mode: Mode,
  instance: Instance | undefined,
): WorkerResources {
  return instance?.workers?.[role]?.resources ?? RESOURCES[role](mode);
}

/** `cf build`'s mode as ours: anything but "production" is local (cf's default differs by bundler). */
export function modeOf(mode: string | undefined): Mode {
  return mode === "production" ? "production" : "local";
}

export function workerConfig(
  role: Role,
  entrypoint: NonNullable<WorkerConfig["entrypoint"]>,
  cfMode: string | undefined,
): BuiltConfig {
  const mode = modeOf(cfMode);
  const production = mode === "production";
  const instance = readInstance();
  const spec = workerSpec(role);
  const own = resourcesOf(role, mode, instance);
  const name = workerName(role, instance);
  const env: WorkerEnv = {};

  // The Workers it calls: each one's service, and the Durable Object classes it calls directly.
  // GITHOST_WITHOUT_AGAINST=1 leaves out an edge against the graph's order, for a fresh instance's first upload
  // of its Worker, before its target exists (scripts/selfhost/order.ts).
  const without = process.env["GITHOST_WITHOUT_AGAINST"] === "1";
  for (const e of edgesIn(spec, mode)) {
    if (without && e.against === true) continue;
    const to = workerName(e.to, instance);
    env[serviceBinding(e.to)] = bindings.worker({ worker: to });
    for (const c of e.classes)
      env[c] = bindings.durableObject({ worker: to, exportName: c });
  }
  // Its own classes, bound by their names as callers bind them.
  for (const c of spec.defines)
    env[c] = bindings.durableObject({ worker: name, exportName: c });

  for (const d of own.d1)
    env[d.binding] = bindings.d1({
      name: d.name,
      ...(d.id !== undefined ? { id: d.id } : {}),
    });
  for (const b of own.r2) env[b.binding] = bindings.r2({ name: b.name });
  for (const k of own.kv)
    env[k.binding] = bindings.kv(k.id !== undefined ? { id: k.id } : {});
  for (const u of own.uses) {
    const owner = resourcesOf(u.owner, mode, instance);
    if (u.kind === "d1") {
      const d = owner.d1.find((x) => x.binding === u.binding);
      if (d === undefined) throw missing(role, u.owner, "d1", u.binding);
      env[d.binding] = bindings.d1({
        name: d.name,
        ...(d.id !== undefined ? { id: d.id } : {}),
      });
    } else if (u.kind === "r2") {
      const b = owner.r2.find((x) => x.binding === u.binding);
      if (b === undefined) throw missing(role, u.owner, "r2", u.binding);
      env[b.binding] = bindings.r2({ name: b.name });
    } else {
      const k = owner.kv.find((x) => x.binding === u.binding);
      if (k === undefined) throw missing(role, u.owner, "kv", u.binding);
      env[k.binding] = bindings.kv(k.id !== undefined ? { id: k.id } : {});
    }
  }
  for (const q of own.queues.producers)
    env[q.binding] = bindings.queue({ name: q.queue });
  for (const l of own.ratelimits) {
    if (production && l.namespaceId === "")
      throw new Error(
        `${role}: ${l.binding} has no namespace id; an instance's config sets it (selfhost), since ids are per account`,
      );
    env[l.binding] = bindings.rateLimit({
      namespace: l.namespaceId,
      simple: { limit: l.limit, period: l.period },
    });
  }
  // Push hooks run in the hooks Worker's Loader, on every instance (lead's call: no switch).
  if (role === "hooks") env.HookLoader = bindings.workerLoader();
  // Which upload it runs, in both modes (Miniflare binds one locally, untagged).
  if (spec.version === true) env[VERSION_BINDING] = bindings.versionMetadata();

  for (const [k, v] of Object.entries(own.vars)) env[k] = bindings.text(v);
  if (production) {
    for (const [k, v] of Object.entries(instance?.workers?.[role]?.vars ?? {}))
      env[k] = bindings.text(v);
    if (MCP_ORIGIN in own.vars)
      env[MCP_ORIGIN] = bindings.text(mcpOriginOf(role, instance));
    if (OWN_HOSTS in own.vars)
      env[OWN_HOSTS] = bindings.text(ownHostsOf(role, instance));
    for (const s of own.secrets) env[s] = bindings.secret();
    // The commit it's deployed from, which a secret change can't take away as it does the tag.
    const commit = process.env[COMMIT_VAR];
    if (commit !== undefined && commit !== "")
      env[COMMIT_VAR] = bindings.text(commit);
  } else {
    // Locally a secret is a var serve fills in; empty, the code refuses at use.
    for (const s of own.secrets) env[s] = bindings.text("");
  }

  // One Container application per class, with each of its images (listed once per image).
  const classes = new Map<string, ContainerResource[]>();
  if (production)
    for (const c of own.containers)
      classes.set(c.className, [...(classes.get(c.className) ?? []), c]);
  const containers = [...classes].map(([className, images]) => {
    const names = new Set(images.map((c) => c.name));
    if (names.size !== 1)
      throw new Error(
        `${className}: its images name more than one Container application: ${[...names].join(", ")}`,
      );
    return {
      className,
      definition: defineContainer({
        name: images[0]!.name,
        schedulingPolicy: "durable-object",
        // The Container's own stdout and stderr in Workers Logs, for an image that says its output
        // holds no secret (the engine's upload-pack, fill and evict lines, a panic). Set either way:
        // an application that leaves it out keeps whatever it had, not the Worker's setting.
        observability: {
          logs: { enabled: images.some((c) => c.logs === true) },
        },
        images: Object.fromEntries(
          images.map((c) => {
            if (c.image === undefined && c.target !== undefined)
              // Wrangler builds a Dockerfile's last stage only: a stage's image is built and pinned first.
              throw new Error(
                `${className}/${c.key}: a Dockerfile stage (${c.target}) has to be built and pinned by digest`,
              );
            return [
              c.key,
              c.image !== undefined
                ? { reference: c.image }
                : { dockerfile: c.dockerfile, buildContext: c.buildContext },
            ];
          }),
        ),
      }),
    };
  });
  const withContainer = new Map(
    containers.map((c) => [c.className, c.definition]),
  );
  const host = instance?.workers?.[role]?.host;

  return {
    worker: {
      name,
      entrypoint,
      compatibilityDate: COMPATIBILITY_DATE,
      // Every Worker's `fetch` goes out as the internet's does. Without this flag, Cloudflare sends a
      // request for the instance's own zone straight to the origin server, past its security settings,
      // and several Workers fetch addresses other people choose (a webhook's, an image's in Markdown,
      // an OAuth client's, a browser's push service): on a zone with other sites, those would be
      // reachable from inside. engine also needs it for a CI runner's calls to the instance's host.
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      exports: {
        // Its cache-enabled entrypoints (edge-cache.md); the default stays uncached.
        ...Object.fromEntries(
          (spec.cached ?? []).map((e) => [
            e,
            exports.worker({ cache: { enabled: true } }),
          ]),
        ),
        ...Object.fromEntries(
          spec.defines.map((c) => {
            const container = withContainer.get(c);
            return [
              c,
              exports.durableObject(
                container !== undefined
                  ? { storage: "sqlite", container }
                  : { storage: "sqlite" },
              ),
            ];
          }),
        ),
      },
      env,
      triggers: [
        // Its apex paths, on the instance's own host, ahead of the router's custom domain.
        ...(production && instance !== undefined
          ? (spec.apex ?? []).map((p) =>
              triggers.fetch({ pattern: `${instance.host}${p}` }),
            )
          : []),
        ...own.queues.consumers.map((q) =>
          triggers.queue({
            name: q.queue,
            maxBatchSize: q.maxBatchSize,
            maxBatchTimeout: q.maxBatchTimeout,
            maxRetries: q.maxRetries,
            ...(q.deadLetterQueue !== undefined
              ? { deadLetterQueue: q.deadLetterQueue }
              : {}),
          }),
        ),
        ...(own.crons ?? []).map((c) =>
          triggers.scheduled({ schedule: c.schedule }),
        ),
      ],
      // Its worst invocation's declared subrequests (resources.ts `subrequests`), plus the margin;
      // and its CPU, where it declares more than the default (`cpuMs`).
      limits: {
        subrequests: subrequestLimit(own.subrequests),
        ...(own.cpuMs !== undefined ? { cpuMs: own.cpuMs } : {}),
      },
      ...(production
        ? {
            ...(host !== undefined
              ? { domains: spec.www === true ? [host, `www.${host}`] : [host] }
              : {}),
            workersDev: false,
            previewUrls: false,
            // Workers Logs, without Cloudflare's invocation logs: those carry each request's headers,
            // and so every caller's token and cookie. What a Worker logs itself never holds one. Set
            // on each deploy, so the dashboard can't leave it on.
            observability: {
              enabled: true,
              logs: { enabled: true, invocationLogs: false },
            },
          }
        : {}),
    },
    containers: containers.map((c) => c.definition),
  };
}

function missing(
  role: Role,
  owner: Role,
  kind: string,
  binding: string,
): Error {
  return new Error(
    `${role} uses ${owner}'s ${kind} ${binding}, which ${owner}'s resources.ts doesn't declare`,
  );
}
