// From the gateway's resources to one instance (scripts/selfhost/instance.ts), which both Workers'
// cloudflare.config.ts read when `pnpm selfhost` builds and deploys them.
//
// apps/gateway/resources.ts is the template: every resource the gateway binds, with `githost-`
// names. An instance renames them to its prefix, fills in its D1 ids, pins its container images
// by digest, and names the secrets it has. Nothing here knows which databases, buckets or queues
// exist: they're read from the resources, so one added there is provisioned on the next run.

import { SECRETS } from "../../apps/gateway/resources.ts";
import type { GatewayResources } from "../../apps/gateway/resources.ts";
import type { Config, SigninConfig } from "./config.ts";
import type { Instance } from "./instance.ts";

/** The Workers' names before an instance renames them. */
export const GATEWAY = "githost-gateway";
export const WEB = "githost-web";

/** What the resources ask to exist in the account. */
export interface Resources {
  d1: {
    binding: string;
    name: string;
    migrationsDir?: string | undefined;
  }[];
  r2: string[];
  queues: string[];
  images: { className: string; key: string; dockerfile: string }[];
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
 * (program projects/architecture/events.md): the resources, plus a consumer on each of its shard
 * queues, configured as shard 0's, and nothing that sends to them. Every send goes to shard 0's
 * queues, and what the copies still hold drains through their consumers (the gateway's consumerFor
 * takes `<queue>-i` as `<queue>`'s). `draining` lists them, for the run to say: once they're empty,
 * remove `eventShards` and run again, which drops their consumers and lists the queues as unused.
 * With n absent or 1 it's the resources as they are.
 */
export function drainShards(
  resources: GatewayResources,
  n = 1,
): { resources: GatewayResources; draining: string[] } {
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`eventShards must be a whole number, 1 or more: ${n}`);
  const draining: string[] = [];
  const consumers = [...resources.queues.consumers];
  for (const queue of SHARDED_UNTIL_2026_12) {
    const c = consumers.find((x) => x.queue === queue);
    if (c === undefined) continue;
    for (let i = 1; i < n; i++) {
      consumers.push({ ...c, queue: `${queue}-${i}` });
      draining.push(`${queue}-${i}`);
    }
  }
  return {
    resources: { ...resources, queues: { ...resources.queues, consumers } },
    draining,
  };
}

/** What the resources ask to exist in the account. */
export function resourcesOf(r: GatewayResources): Resources {
  const queues = new Set<string>();
  for (const p of r.queues.producers) queues.add(p.queue);
  for (const c of r.queues.consumers) {
    queues.add(c.queue);
    if (c.deadLetterQueue !== undefined) queues.add(c.deadLetterQueue);
  }
  return {
    d1: r.d1.map((d) => ({
      binding: d.binding,
      name: d.name,
      migrationsDir: d.migrationsDir,
    })),
    r2: r.r2.map((b) => b.name),
    queues: [...queues],
    images: r.containers.map((c) => ({
      className: c.className,
      key: c.key,
      dockerfile: c.dockerfile,
    })),
    secrets: [...r.secrets],
  };
}

/**
 * The sign-in settings that aren't credentials, as Worker vars, for the providers that are on
 * (docs/selfhost/signin.md). Client ids and secrets are secrets, from the secrets folder.
 */
function signinVars(
  signin: SigninConfig = {},
  on: ReadonlySet<string> = new Set(),
): Record<string, string> {
  // The config file may leave a setting out or empty (""): both read as unset.
  const githubUrl = signin.github?.url ?? "";
  const oidcName = signin.oidc?.name ?? "";
  const v: Record<string, string> = {};
  // GitHub Enterprise Server's base URL; github.com when absent.
  if (on.has("github") && githubUrl !== "") v.AUTH_GITHUB_URL = githubUrl;
  if (on.has("oidc")) {
    v.AUTH_OIDC_ISSUER = signin.oidc?.issuer ?? "";
    if (oidcName !== "") v.AUTH_OIDC_NAME = oidcName;
  }
  return v;
}

/**
 * One instance, from the gateway's resources.
 * - cfg: the instance config (host, prefix, signin, push, rateLimitNamespace)
 * - d1Ids: database name (renamed) -> id
 * - images: `${className}/${key}` -> image reference; absent keeps the Dockerfile build
 * - secrets: the gateway secrets to declare: those it has, and those this run sets
 * - withWeb: false for the first deploy, before the web Worker exists to bind to
 * - providers: the sign-in providers that are on (their credentials are in the secrets folder)
 */
export function resolveInstance(
  resources: GatewayResources,
  {
    cfg,
    d1Ids = {},
    images = {},
    secrets,
    withWeb = true,
    providers = new Set<string>(),
  }: {
    cfg: Config;
    d1Ids?: Record<string, string> | undefined;
    images?: Record<string, string> | undefined;
    secrets: string[];
    withWeb?: boolean | undefined;
    providers?: ReadonlySet<string>;
  },
): Instance {
  const rn = renamer(cfg.prefix);
  const host = cfg.host ?? "";
  if (host === "") throw new Error("an instance needs a hostname");
  const ns = cfg.rateLimitNamespace;
  const r: GatewayResources = {
    d1: resources.d1.map((d) => {
      const name = rn(d.name);
      const id = d1Ids[name] ?? "";
      if (id === "") throw new Error(`no id for D1 database ${name}`);
      return { ...d, name, id };
    }),
    r2: resources.r2.map((b) => ({ ...b, name: rn(b.name) })),
    queues: {
      producers: resources.queues.producers.map((p) => ({
        ...p,
        queue: rn(p.queue),
      })),
      consumers: resources.queues.consumers.map((c) => ({
        ...c,
        queue: rn(c.queue),
        ...(c.deadLetterQueue !== undefined
          ? { deadLetterQueue: rn(c.deadLetterQueue) }
          : {}),
      })),
    },
    containers: resources.containers.map((c) => {
      const ref = images[`${c.className}/${c.key}`] ?? "";
      return { ...c, name: rn(c.name), ...(ref !== "" ? { image: ref } : {}) };
    }),
    services: withWeb
      ? resources.services.map((s) => ({ ...s, service: rn(s.service) }))
      : resources.services.filter((s) => s.binding !== "WebService"),
    // Unset when left out, empty or 0 (the config file's own JSON). A set namespace is the first
    // limiter's, and each other keeps its distance from the first: one shared id would make the
    // limiters share their counts (AnonLimiter 1001, GitStartLimiter 1002 and GitLimiter 1003 become N, N + 1 and N + 2).
    ratelimits:
      ns !== undefined && ns !== "" && ns !== 0
        ? resources.ratelimits.map((l) => ({
            ...l,
            namespaceId: String(
              Number(ns) +
                Number(l.namespaceId) -
                Number(resources.ratelimits[0]!.namespaceId),
            ),
          }))
        : resources.ratelimits,
    secrets: [...new Set(secrets)].sort(),
  };
  const packs = r.r2.find((b) => b.binding === "packs")?.name;
  return {
    gateway: rn(GATEWAY),
    web: rn(WEB),
    host,
    vars: {
      // The operator's own settings first: varsRefusal keeps them off every name set below.
      ...cfg.vars,
      PUBLIC_ORIGIN: `https://${host}`,
      // R2's S3 API, for presigned URLs (the credentials are secrets: R2_ACCESS_KEY_ID and
      // R2_SECRET_ACCESS_KEY). An account id isn't a secret.
      ...(cfg.accountId !== undefined &&
      cfg.accountId !== "" &&
      packs !== undefined
        ? {
            R2_S3_ENDPOINT: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
            R2_BUCKET: packs,
          }
        : {}),
      ...signinVars(cfg.signin, providers),
      // Web Push's contact; absent, the gateway uses the instance's origin (docs/selfhost/push.md).
      ...(cfg.push?.subject !== undefined && cfg.push.subject !== ""
        ? { VAPID_SUBJECT: cfg.push.subject }
        : {}),
    },
    withWeb,
    resources: r,
  };
}

/** Vars `pnpm selfhost` sets itself, or only a local serve may: never the operator's `vars`. */
const OWN_VARS = new Set([
  "PUBLIC_ORIGIN",
  "R2_S3_ENDPOINT",
  "R2_BUCKET",
  "ENGINE_URL",
  "SUBREQUEST_BUDGET",
  "VAPID_SUBJECT",
  "EVENT_SHARDS",
  // Local only: DEV_CLOCK moves every timestamp (docs/selfhost/deploy.md); the rest are serve's.
  "DEV_CLOCK",
  "RUNNER_URL",
  "RUN_ID",
  "AUDIT",
  // Tests only (apps/gateway/src/env.ts).
  "IMAGE_PROXY_PRIVATE_TARGETS",
  "OAUTH_CIMD_ALLOW_LOOPBACK",
  "STRIPE_API_BASE",
  "ORPHAN_AGE_MS",
  "NOTIFY_SETTLE",
  "PUSH_ORIGINS",
  "RATE_LIMITS",
]);

/** Why githost.config.jsonc's `vars` can't be deployed, or undefined when it can. */
export function varsRefusal(vars: unknown): string | undefined {
  if (vars === undefined) return undefined;
  if (typeof vars !== "object" || vars === null || Array.isArray(vars))
    return 'vars must be an object of names and string values: { "PLANS": "{…}" }.';
  for (const [k, v] of Object.entries(vars)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(k))
      return `vars: "${k}" isn't a var name (capitals, digits and underscores).`;
    if (typeof v !== "string")
      return `vars.${k} must be a string (JSON, such as PLANS, goes in as a string).`;
    if (SECRETS.includes(k))
      return `vars.${k} is a secret: vars are readable by anyone who can see the Worker's settings. Set it with \`pnpm exec wrangler secret put ${k} --name <prefix>-gateway\` in apps/gateway.`;
    if (OWN_VARS.has(k) || k.startsWith("AUTH_"))
      return `vars.${k} is set by \`pnpm selfhost\` itself${k.startsWith("AUTH_") ? " (from signin)" : ""}, or only by a local serve: remove it from vars.`;
  }
  return undefined;
}
