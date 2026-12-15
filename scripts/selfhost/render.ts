// From the Workers' own resources (config/workers.ts, apps/<role>/resources.ts) to one instance
// (scripts/selfhost/instance.ts), which every Worker's cloudflare.config.ts reads when `pnpm
// selfhost` builds and deploys it.
//
// Each Worker's resources.ts names what it owns, with `githost-` names. An instance renames them
// to its prefix, fills in D1 and KV ids, pins container images by digest, sets its vars and names
// the secrets each Worker declares. Nothing here names a Worker, a database or a queue: they're
// read from the data, so a Worker or a resource added there is provisioned on the next run.
import { RESOURCES } from "../../config/all-resources.ts";
import type {
  WorkerInstance,
  WorkerResources,
} from "../../config/resources.ts";
import { WORKERS, type Role } from "../../config/workers.ts";
import type { SigninConfig } from "./config.ts";

/** Every Worker's resources in production, by role, before an instance resolves them. */
export function productionResources(): Record<Role, WorkerResources> {
  return Object.fromEntries(
    WORKERS.map((w) => [w.role, RESOURCES[w.role]("production")]),
  ) as Record<Role, WorkerResources>;
}

/** What the Workers ask to exist in the account, each named once, by its declaring Worker. */
export interface Provision {
  /** D1 databases, with the Worker that declares them and their migrations, from that Worker's package. */
  d1: { role: Role; binding: string; name: string; migrationsDir: string }[];
  r2: string[];
  kv: string[];
  queues: string[];
  images: { role: Role; className: string; key: string; dockerfile: string }[];
}

export function provisionOf(res: Record<Role, WorkerResources>): Provision {
  const p: Provision = { d1: [], r2: [], kv: [], queues: [], images: [] };
  const queues = new Set<string>();
  for (const w of WORKERS) {
    const r = res[w.role];
    for (const d of r.d1)
      p.d1.push({
        role: w.role,
        binding: d.binding,
        name: d.name,
        migrationsDir: d.migrationsDir,
      });
    for (const b of r.r2) if (!p.r2.includes(b.name)) p.r2.push(b.name);
    for (const k of r.kv) if (!p.kv.includes(k.name)) p.kv.push(k.name);
    for (const q of r.queues.producers) queues.add(q.queue);
    for (const c of r.queues.consumers) {
      queues.add(c.queue);
      if (c.deadLetterQueue !== undefined) queues.add(c.deadLetterQueue);
    }
    for (const c of r.containers)
      p.images.push({
        role: w.role,
        className: c.className,
        key: c.key,
        dockerfile: c.dockerfile,
      });
  }
  p.queues = [...queues];
  return p;
}

/** `githost-events` -> `<prefix>-events`. Names not starting `githost-` are left alone. */
export const renamer =
  (prefix: string) =>
  (name: string): string =>
    name.replace(/^githost(?=-)/, prefix);

/** The sign-in settings as vars (names agreed with sign-in: docs/selfhost/signin.md). */
export function signinVars(signin: SigninConfig = {}): Record<string, string> {
  // The config file may leave a setting out or empty (""): both read as unset.
  const github = signin.github?.clientId ?? "";
  const githubUrl = signin.github?.url ?? "";
  const google = signin.google?.clientId ?? "";
  const issuer = signin.oidc?.issuer ?? "";
  const oidc = signin.oidc?.clientId ?? "";
  const oidcName = signin.oidc?.name ?? "";
  const v: Record<string, string> = {};
  if (github !== "") v.AUTH_GITHUB_CLIENT_ID = github;
  // GitHub Enterprise Server's base URL; github.com when absent.
  if (github !== "" && githubUrl !== "") v.AUTH_GITHUB_URL = githubUrl;
  if (google !== "") v.AUTH_GOOGLE_CLIENT_ID = google;
  if (issuer !== "" && oidc !== "") {
    v.AUTH_OIDC_ISSUER = issuer;
    v.AUTH_OIDC_CLIENT_ID = oidc;
    if (oidcName !== "") v.AUTH_OIDC_NAME = oidcName;
  }
  return v;
}

/** A public Worker's hostname: its label under the instance's (`api` -> `api.<host>`). */
export const hostOf = (label: string, host: string): string =>
  label === "" ? host : `${label}.${host}`;

export interface Resolve {
  prefix: string;
  host: string;
  /** D1 and KV ids by (renamed) name. */
  ids: Record<string, string>;
  /** `${className}/${key}` -> image reference; absent keeps the Dockerfile build. */
  images: Record<string, string>;
  /** The secrets each Worker declares this run: those it has, and those this run gives it. */
  secrets: Partial<Record<Role, string[]>>;
  /** The instance's vars, by name: each set on the Workers that declare it. */
  vars: Record<string, string>;
  /** Rate limiter namespaces by binding, replacing each limiter's own. */
  rateLimitNamespaces?: Record<string, string> | undefined;
}

/**
 * Every Worker's instance entry, and the vars no Worker declares (the run says so; none is set).
 * A var is set on exactly the Workers whose resources.ts declare it.
 */
export function resolveWorkers(
  res: Record<Role, WorkerResources>,
  o: Resolve,
): { workers: Record<Role, WorkerInstance>; undeclared: string[] } {
  const rn = renamer(o.prefix);
  const id = (name: string) => {
    const v = o.ids[name];
    if (v === undefined || v === "") throw new Error(`no id for ${name}`);
    return v;
  };
  const declared = new Set<string>();
  const workers = {} as Record<Role, WorkerInstance>;
  for (const w of WORKERS) {
    const r = res[w.role];
    const vars: Record<string, string> = {};
    for (const k of Object.keys(r.vars)) {
      declared.add(k);
      const v = o.vars[k];
      if (v !== undefined) vars[k] = v;
    }
    workers[w.role] = {
      name: rn(`githost-${w.role}`),
      ...(w.host !== undefined ? { host: hostOf(w.host, o.host) } : {}),
      vars,
      resources: {
        ...r,
        d1: r.d1.map((d) => ({ ...d, name: rn(d.name), id: id(rn(d.name)) })),
        r2: r.r2.map((b) => ({ ...b, name: rn(b.name) })),
        kv: r.kv.map((k) => ({ ...k, name: rn(k.name), id: id(rn(k.name)) })),
        queues: {
          producers: r.queues.producers.map((p) => ({
            ...p,
            queue: rn(p.queue),
          })),
          consumers: r.queues.consumers.map((c) => ({
            ...c,
            queue: rn(c.queue),
            ...(c.deadLetterQueue !== undefined
              ? { deadLetterQueue: rn(c.deadLetterQueue) }
              : {}),
          })),
        },
        containers: r.containers.map((c) => {
          const ref = o.images[`${c.className}/${c.key}`] ?? "";
          return {
            ...c,
            name: rn(c.name),
            ...(ref !== "" ? { image: ref } : {}),
          };
        }),
        ratelimits: r.ratelimits.map((l) => {
          const ns = o.rateLimitNamespaces?.[l.binding] ?? "";
          return ns !== "" ? { ...l, namespaceId: ns } : l;
        }),
        secrets: [...new Set(o.secrets[w.role] ?? [])].sort(),
      },
    };
  }
  return {
    workers,
    undeclared: Object.keys(o.vars).filter((k) => !declared.has(k)),
  };
}

/** Vars `pnpm selfhost` sets itself, or only a local serve may: never the operator's `vars`. */
const OWN_VARS = new Set([
  "PUBLIC_ORIGIN",
  "VAPID_SUBJECT",
  "VAPID_PUBLIC_KEY",
  "PRINCIPAL_PUBLIC_KEYS",
  "SERVICE_PUBLIC_KEYS",
  // Local only: DEV_CLOCK moves every timestamp (docs/selfhost/deploy.md); the rest are serve's or tests'.
  "DEV_CLOCK",
  "ENGINE_URL",
  "RUNNER_URL",
  "RUN_ID",
  "STRICT",
  "AUDIT",
  "SUBREQUEST_BUDGET",
  "IMAGE_PROXY_PRIVATE_TARGETS",
  "OAUTH_CIMD_ALLOW_LOOPBACK",
  "STRIPE_API_BASE",
  "ORPHAN_AGE_MS",
  "NOTIFY_SETTLE",
  "PUSH_ORIGINS",
  "RATE_LIMITS",
]);

/** Why githost.config.jsonc's `vars` can't be deployed, or undefined when it can. */
export function varsRefusal(
  vars: unknown,
  secrets: ReadonlySet<string>,
): string | undefined {
  if (vars === undefined) return undefined;
  if (typeof vars !== "object" || vars === null || Array.isArray(vars))
    return 'vars must be an object of names and string values: { "PLANS": "{…}" }.';
  for (const [k, v] of Object.entries(vars)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(k))
      return `vars: "${k}" isn't a var name (capitals, digits and underscores).`;
    if (typeof v !== "string")
      return `vars.${k} must be a string (JSON, such as PLANS, goes in as a string).`;
    if (secrets.has(k))
      return `vars.${k} is a secret: vars are readable by anyone who can see the Worker's settings. It goes in the secrets folder (docs/selfhost/index.md, "The secrets folder").`;
    if (OWN_VARS.has(k) || k.startsWith("AUTH_"))
      return `vars.${k} is set by \`pnpm selfhost\` itself${k.startsWith("AUTH_") ? " (from signin)" : ""}, or only by a local serve: remove it from vars.`;
  }
  return undefined;
}
