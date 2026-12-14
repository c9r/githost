// From the production templates to one instance's wrangler configurations.
//
// apps/gateway/wrangler.production.jsonc is the template: every binding githost needs, with
// `githost-` names and placeholder ids. The rendered config (apps/gateway/wrangler.selfhost.jsonc,
// gitignored) has the instance's names, hostname, resource ids and image digests. The web
// Worker's config comes from the Astro build (apps/web/dist/server/wrangler.json) and is rendered
// beside it as wrangler.selfhost.json.
//
// Nothing here knows which D1 databases, buckets or queues exist: they're read from the template,
// so a binding added to it is provisioned on the next run.

import type { Config, SigninConfig } from "./config.ts";

/** An image entry of a container in the template: the Dockerfile to build, or an image reference. */
export interface ContainerImage {
  dockerfile?: string;
  image?: string;
  [other: string]: unknown;
}

/** apps/gateway/wrangler.production.jsonc, as far as this command reads or rewrites it. */
export interface Template {
  $schema?: string;
  name: string;
  routes?: { pattern: string; custom_domain: boolean }[];
  workers_dev?: boolean;
  preview_urls?: boolean;
  vars?: Record<string, string>;
  d1_databases?: {
    binding: string;
    database_name: string;
    database_id?: string;
    /** Its migration files, which the deploy applies first (wrangler d1 migrations apply). */
    migrations_dir?: string;
  }[];
  r2_buckets?: { bucket_name: string }[];
  queues?: {
    producers?: { binding: string; queue: string }[];
    consumers?: {
      queue: string;
      max_batch_size?: number;
      dead_letter_queue?: string | undefined;
    }[];
  };
  containers?: {
    class_name: string;
    images?: Record<string, ContainerImage>;
  }[];
  services?: { binding: string; service: string }[];
  ratelimits?: { namespace_id?: string }[];
  secrets?: { required?: string[] };
  [other: string]: unknown;
}

/** The Astro build's wrangler.json for the web Worker. */
export interface BuiltWeb {
  name: string;
  topLevelName?: string | undefined;
  configPath?: string;
  userConfigPath?: string;
  workers_dev?: boolean;
  preview_urls?: boolean;
  services?: { service: string }[];
  [other: string]: unknown;
}

/** What the template asks to exist, with each container image as the template names it. */
export interface Resources {
  d1: { binding: string; name: string }[];
  r2: string[];
  queues: string[];
  images: ({ className: string; key: string } & ContainerImage)[];
  secrets: string[];
}

/** `githost-events` -> `<prefix>-events`. Names not starting `githost-` are left alone. */
export const renamer =
  (prefix: string) =>
  (name: string): string =>
    name.replace(/^githost(?=-)/, prefix);

/** The queues githost sharded by tenant until 2026-12 (`eventShards`), copy i > 0 on `<queue>-i`. */
export const SHARDED_UNTIL_2026_12 = [
  "githost-events",
  "githost-index",
  "githost-ci",
  "githost-collab",
  "githost-notify",
  "githost-notify-deliver",
  "githost-hooks",
  "githost-hook-deliveries",
  "githost-pushed",
  "githost-search",
];

/**
 * An instance configured with `eventShards` n > 1 from before the event path went to one queue each
 * (program projects/architecture/events.md): the template, plus a consumer on each of its shard
 * queues, configured as shard 0's, and nothing that sends to them. Every send goes to shard 0's
 * queues, and what the copies still hold drains through their consumers (the gateway's consumerFor
 * takes `<queue>-i` as `<queue>`'s). `draining` lists them, for the run to say: once they're empty,
 * remove `eventShards` and run again, which drops their consumers and lists the queues as unused.
 * With n absent or 1 it's the template as it is.
 */
export function drainShards(
  template: Template,
  n = 1,
): { template: Template; draining: string[] } {
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`eventShards must be a whole number, 1 or more: ${n}`);
  const t = structuredClone(template);
  const draining: string[] = [];
  const consumers = t.queues?.consumers ?? [];
  for (const queue of SHARDED_UNTIL_2026_12) {
    const c = consumers.find((x) => x.queue === queue);
    if (c === undefined) continue;
    for (let i = 1; i < n; i++) {
      consumers.push({ ...c, queue: `${queue}-${i}` });
      draining.push(`${queue}-${i}`);
    }
  }
  return { template: t, draining };
}

/** What the template asks to exist in the account. */
export function resourcesOf(template: Template): Resources {
  const queues = new Set<string>();
  for (const p of template.queues?.producers ?? []) queues.add(p.queue);
  for (const c of template.queues?.consumers ?? []) {
    queues.add(c.queue);
    if (c.dead_letter_queue !== undefined) queues.add(c.dead_letter_queue);
  }
  const images: Resources["images"] = [];
  for (const c of template.containers ?? [])
    for (const [key, img] of Object.entries(c.images ?? {}))
      images.push({ className: c.class_name, key, ...img });
  return {
    d1: (template.d1_databases ?? []).map((d) => ({
      binding: d.binding,
      name: d.database_name,
    })),
    r2: (template.r2_buckets ?? []).map((b) => b.bucket_name),
    queues: [...queues],
    images,
    secrets: template.secrets?.required ?? [],
  };
}

/** The sign-in settings as Worker vars (names agreed with sign-in: docs/selfhost/signin.md). */
function signinVars(signin: SigninConfig = {}): Record<string, string> {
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

/**
 * The gateway's config for this instance.
 * - cfg: the instance config (host, prefix, signin, push, rateLimitNamespace)
 * - d1Ids: database name (renamed) -> id
 * - images: `${className}/${key}` -> image reference; absent keeps the template's Dockerfile build
 * - withWeb: false for the first deploy, before the web Worker exists to bind to
 */
export function renderGateway(
  template: Template,
  {
    cfg,
    d1Ids = {},
    images = {},
    withWeb = true,
  }: {
    cfg: Config;
    d1Ids?: Record<string, string>;
    images?: Record<string, string>;
    withWeb?: boolean;
  },
): Template {
  const rn = renamer(cfg.prefix);
  const t = structuredClone(template);
  delete t.$schema;
  t.name = rn(t.name);
  t.routes = [{ pattern: cfg.host!, custom_domain: true }];
  // Only the instance's own hostname: no *.workers.dev or preview URLs, whose origin wouldn't
  // match PUBLIC_ORIGIN (and would serve the host on a second name).
  t.workers_dev = false;
  t.preview_urls = false;
  t.vars = {
    ...t.vars,
    PUBLIC_ORIGIN: `https://${cfg.host}`,
    ...signinVars(cfg.signin),
    // Web Push's contact; absent, the gateway uses the instance's origin (docs/selfhost/push.md).
    ...(cfg.push?.subject !== undefined && cfg.push.subject !== ""
      ? { VAPID_SUBJECT: cfg.push.subject }
      : {}),
  };
  for (const d of t.d1_databases ?? []) {
    d.database_name = rn(d.database_name);
    const id = d1Ids[d.database_name] ?? "";
    if (id === "") throw new Error(`no id for D1 database ${d.database_name}`);
    d.database_id = id;
  }
  for (const b of t.r2_buckets ?? []) b.bucket_name = rn(b.bucket_name);
  for (const p of t.queues?.producers ?? []) p.queue = rn(p.queue);
  for (const c of t.queues?.consumers ?? []) {
    c.queue = rn(c.queue);
    if (c.dead_letter_queue !== undefined)
      c.dead_letter_queue = rn(c.dead_letter_queue);
  }
  for (const c of t.containers ?? [])
    for (const key of Object.keys(c.images ?? {})) {
      const ref = images[`${c.class_name}/${key}`] ?? "";
      if (ref !== "") c.images![key] = { image: ref };
    }
  if (withWeb) for (const s of t.services ?? []) s.service = rn(s.service);
  else
    t.services = (t.services ?? []).filter((s) => s.binding !== "WebService");
  // Unset when left out, empty or 0 (the config file's own JSON).
  const ns = cfg.rateLimitNamespace;
  if (ns !== undefined && ns !== "" && ns !== 0)
    for (const r of t.ratelimits ?? []) r.namespace_id = String(ns);
  return t;
}

/** The web Worker's config: the Astro build's, renamed, bound to this instance's gateway. */
export function renderWeb(built: BuiltWeb, { cfg }: { cfg: Config }): BuiltWeb {
  const rn = renamer(cfg.prefix);
  const w = structuredClone(built);
  delete w.configPath;
  delete w.userConfigPath;
  w.name = rn(w.name);
  if (w.topLevelName !== undefined) w.topLevelName = rn(w.topLevelName);
  // Reached only through the gateway's WEB binding.
  w.workers_dev = false;
  w.preview_urls = false;
  for (const s of w.services ?? []) s.service = rn(s.service);
  return w;
}

export const GENERATED_HEADER = (from: string): string =>
  `// Generated by \`pnpm selfhost\` from ${from} and githost.config.jsonc. Don't edit: rerun it.\n`;
