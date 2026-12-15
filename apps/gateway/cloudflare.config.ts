// The gateway Worker, local and production in one config (`cf build --mode local` for serve and
// tests, `--mode production` to deploy). There are no hand-kept copies: wrangler.production.jsonc
// let the two drift, and production went out without HookLoader.
//
// Durable Object classes are declared as they are now, with no migration history: githost
// migrates its own storage (each aspect's .sql through applyAspectMigrations), and a tombstone
// goes in only when a class a deploy has created is retired (the owner, via lead, 2026-12-14).
//
// An instance's names, ids, host and vars come resolved from scripts/selfhost (GITHOST_INSTANCE),
// and this config only maps them to bindings.
import {
  bindings,
  defineConfig,
  defineContainer,
  exports,
  triggers,
  type Bindings,
} from "cf/config";
import { readInstance } from "../../scripts/selfhost/instance.ts";
import { resources, type GatewayResources, type Mode } from "./resources.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/** The Durable Object classes with storage, each bound under its env.ts name. */
const CLASSES: readonly (readonly [binding: string, className: string])[] = [
  ["REPO", "Repo"],
  ["ACCOUNT", "Account"],
  ["INBOX", "Inbox"],
  ["TENANT", "Tenant"],
  ["RUNNER_QUEUE", "RunnerQueue"],
];

/**
 * The vars serve always sets, declared locally for serve to replace in the Build Output
 * (scripts/serve.ts) and for the test pool as they stand. Each local value is valid as it is:
 * code reads a var with `??` and `new URL`, so "" isn't a safe placeholder (sh-suites: an empty
 * PUBLIC_ORIGIN threw). The secrets are "", which the code treats as unset. Vars serve sets
 * only when given (NOTIFY_SETTLE, ORPHAN_AGE_MS, the sign-in providers…) aren't declared:
 * absent is their default, and serve adds them when set.
 */
const LOCAL_VARS: Readonly<Record<string, string>> = {
  ACCEPTANCE_TOKEN: "",
  INTERNAL_SECRET: "",
  JOB_TOKEN_KEYS: "",
  AUTH_SECRET: "",
  VAPID_KEYS: "",
  ENGINE_URL: "http://127.0.0.1:8788",
  RUNNER_URL: "",
  RUN_ID: "local",
  PUBLIC_ORIGIN: "http://127.0.0.1:8787",
  STRICT: "0",
  DEV_CLOCK: "0",
  AUDIT: "0",
  SUBREQUEST_BUDGET: "enforce",
};

export default defineConfig(({ mode }) => {
  // cf's default mode differs between its bundlers, so anything but "production" is local.
  const m: Mode = mode === "production" ? "production" : "local";
  const production = m === "production";
  const instance = readInstance();
  const r: GatewayResources = instance?.resources ?? resources(m);
  const name = instance?.gateway ?? "githost-gateway";

  const containers = r.containers.map((c) => ({
    resource: c,
    definition: defineContainer({
      name: c.name,
      schedulingPolicy: "durable-object",
      images: {
        [c.key]:
          c.image !== undefined
            ? { reference: c.image }
            : { dockerfile: c.dockerfile, buildContext: c.buildContext },
      },
    }),
  }));

  const env: Bindings = {};
  for (const [binding, exportName] of CLASSES)
    env[binding] = bindings.durableObject({ worker: name, exportName });
  for (const { resource } of containers)
    env[resource.binding] = bindings.durableObject({
      worker: name,
      exportName: resource.className,
    });
  for (const d of r.d1)
    env[d.binding] = bindings.d1({
      name: d.name,
      ...(d.id !== undefined ? { id: d.id } : {}),
    });
  for (const b of r.r2) env[b.binding] = bindings.r2({ name: b.name });
  for (const q of r.queues.producers)
    env[q.binding] = bindings.queue({ name: q.queue });
  // The web Worker. It binds the gateway's UiApi back, so an instance's first deploy goes
  // without it (withWeb false), then web, then the gateway with it (scripts/selfhost).
  if (instance === undefined || instance.withWeb)
    for (const s of r.services)
      env[s.binding] = bindings.worker({
        worker: instance?.web ?? s.service,
        ...(s.entrypoint !== undefined ? { exportName: s.entrypoint } : {}),
      });
  for (const l of r.ratelimits)
    env[l.binding] = bindings.rateLimit({
      namespace: l.namespaceId,
      simple: { limit: l.limit, period: l.period },
    });
  // Push hooks (src/pushhooks/): a repository's .githost/register.ts runs in a Dynamic Worker,
  // billed per use. Always bound: no instance turns hooks off.
  env.HookLoader = bindings.workerLoader();

  if (production) {
    env.ENGINE_URL = bindings.text("http://engine");
    env.PUBLIC_ORIGIN = bindings.text(
      `https://${instance?.host ?? "git.example.com"}`,
    );
    env.SUBREQUEST_BUDGET = bindings.text("count");
    // The gateway enforces the edge's body caps itself (src/limits.ts), so a push over 100 MB is
    // refused with a 413 git shows before the edge cuts the stream at 100 MiB with none.
    env.STRICT = bindings.text("1");
    for (const [k, v] of Object.entries(instance?.vars ?? {}))
      env[k] = bindings.text(v);
    for (const s of r.secrets) env[s] = bindings.secret();
  } else {
    for (const [k, v] of Object.entries(LOCAL_VARS)) env[k] = bindings.text(v);
  }

  return {
    worker: {
      name,
      entrypoint,
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      exports: {
        ...Object.fromEntries(
          CLASSES.map(([, c]) => [
            c,
            exports.durableObject({ storage: "sqlite" }),
          ]),
        ),
        ...Object.fromEntries(
          containers.map(({ resource, definition }) => [
            resource.className,
            exports.durableObject({ storage: "sqlite", container: definition }),
          ]),
        ),
        // Deleted with the D1-direct directory, with its data: D1 is the directory since (program
        // projects/platform/notebooks/registry-design.md), and instances cross by backup and restore.
        Registry: exports.durableObject({ state: "deleted" }),
      },
      env,
      triggers: [
        // The directory's sweep (src/directory/sweep.ts): creates and deletes a request left unfinished.
        triggers.scheduled({ schedule: "*/5 * * * *" }),
        ...r.queues.consumers.map((q) =>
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
      ],
      // The subrequest limit: plat-record supplies `subrequests`, with the test that ties it to
      // src/budget.ts.
      limits: {},
      ...(production
        ? {
            domains: [instance?.host ?? "git.example.com"],
            workersDev: false,
            previewUrls: false,
            observability: { enabled: true },
          }
        : {}),
    },
    containers: containers.map(({ definition }) => definition),
  };
});
