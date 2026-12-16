#!/usr/bin/env node
// `pnpm selfhost`: provision and deploy the split system (config/workers.ts: eight Workers)
// on the operator's Cloudflare account, as one instance under one hostname. The switch's deploy:
// no compatibility with what an instance ran before (no version record, stops, contract check or
// rollback floor). A new prefix is a new instance; `--remove` takes one down whole.
//
//   node scripts/selfhost-system.ts --host githost.ai --prefix gh [--env prod] [--plan]
//          [--config githost.config.jsonc | --instance DIR] [--secrets-dir DIR] [--acceptance]
//          [--namespace 3001] [--rotate-key RING]...
//   node scripts/selfhost-system.ts --remove --host githost.ai --prefix gh [--confirm gh]
//
// Two ways to run it:
//   - the operator's deploy, with the secrets folder (--secrets-dir, or its default): it makes and
//     keeps the keys and gives every Worker its secret values. With --instance DIR as well, it reads
//     DIR's githost.config.jsonc and writes DIR/public.json, the public halves of the keys it kept
//     (scripts/selfhost/instance-repo.ts), for the operator to commit.
//   - a redeploy holding no secrets: --instance DIR and no --secrets-dir. It reads DIR (a clean
//     checkout of the instance's own repository) and gives public.json's vars, and declares each
//     Worker's secrets by name only, the ones its live version has, so Cloudflare keeps their
//     values. It makes no key, claim code or API token: a public half that isn't what the Worker has
//     live, a key it hasn't got, or a secret a Worker needs and hasn't got stops it, for the
//     operator's deploy to fix. --rotate-key needs the secrets folder.
//
// In order:
//   1. the account: the one holding the host's zone, through cf's `githost` profile
//   2. resources, from every Worker's resources.ts in production: D1 (and their migrations), R2,
//      KV, queues (and dead-letter queues), the containers' images (pinned by digest; one
//      the account's registry doesn't hold is built here with Docker and pushed, and a machine
//      without Docker stops, for CI's images.yml to build it)
//   3. secrets: the key set (config/keys.ts) and the instance's own values, kept in the secrets
//      folder before anything uploads them (githost-system.<env>.env); the sign-in providers from
//      githost-auth.<env>.env, and Stripe's two secrets from the same file when it has them
//      (billing stays off without); R2's S3 credentials, a bucket-scoped API token. Without the
//      secrets folder: each Worker's live secrets and vars, read from the version it serves
//   4. the instance file (scripts/selfhost/instance.ts `workers`): each Worker's name, resources
//      resolved, vars and host (web: the host and www; api: api.<host>; mcp: mcp.<host>, which sends
//      everything to <host>/mcp)
//   5. build the wasm and every Worker, then deploy them, leaves first by the production bindings
//      (config/workers.ts), each with its secrets (without the secrets folder: their names only)
//   6. check that every Worker serves this commit, then wait (10 minutes at most) until web and the
//      organizations' Tenants answer on it too (scripts/selfhost/serving.ts)
//
// --rotate-key RING takes the next step of a signing key's rotation (scripts/selfhost/rotate-key.ts:
// publish, switch, retire; RING `principal` for auth's seals, or an issuer's name for its service
// claims), one step per run, refusing a step whose wait isn't over. The key set keeps where it stands.
//
// --plan does every read and builds every Worker for the instance (`cf build --mode production`),
// with placeholder ids for what doesn't exist yet, and creates, writes and uploads nothing. An
// image the registry doesn't hold yet gets a placeholder too, and the plan fails, after building,
// if this machine couldn't build it (no Docker, no buildx, uncommitted inputs).
// --remove lists the instance's Workers and resources, and with --confirm <prefix> deletes them
// (scripts/selfhost/remove.ts).
// Secret values are never printed. Node built-ins and the repository's own modules only.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { RESOURCES } from "../config/all-resources.ts";
import { keyFor, makeKeys, type KeySet } from "../config/keys.ts";
import { ISSUER_NAMES } from "../packages/lib/src/claims.ts";
import {
  confirmRotations,
  isRotatingRing,
  rotateKey,
  type RotatingKeySet,
} from "./selfhost/rotate-key.ts";
import {
  secretProblems,
  type WorkerInstance,
  type WorkerResources,
} from "../config/resources.ts";
import { edgesIn, WORKERS, type Role } from "../config/workers.ts";
import { buildWasm, lock } from "./build.ts";
import { buildAndPush, buildProblem } from "./selfhost/build-image.ts";
import {
  authProfile,
  isNotFound,
  jsonOf,
  realCf,
  said,
  type CfResult,
  type RunOptions,
} from "./selfhost/cf.ts";
import { loadConfig, validHost } from "./selfhost/config.ts";
import { takenHosts, type DnsRecord } from "./selfhost/dns.ts";
import { deployInOrder } from "./selfhost/deploy-in-order.ts";
import {
  builtShape,
  liveShape,
  readLiveVersions,
  uploadProblems,
  type BuiltConfig,
  type LiveVersion,
  type Shape,
} from "./selfhost/drops.ts";
import {
  CONFIG_FILE,
  integrityProblems,
  KEY_VARS,
  liveBindings,
  parsePublicFile,
  PUBLIC_FILE,
  publicFileText,
  secretsToDeclare,
  uncommitted,
  type LiveBindings,
  type PublicFile,
} from "./selfhost/instance-repo.ts";
import {
  ORG_TENANTS_SQL,
  orgTenantsOf,
  readServing,
  servingProblems,
  waitForObjects,
} from "./selfhost/serving.ts";
import { removeInstance, type Removal } from "./selfhost/remove.ts";
import { imageTag, registry, root } from "./selfhost/images.ts";
import { INSTANCE_ENV, type Instance } from "./selfhost/instance.ts";
import { takeCheckout } from "./selfhost/one-at-a-time.ts";
import { zoneOf, type Zone } from "./selfhost/zone.ts";
import {
  defaultSecretsDir,
  envFileName,
  inside,
  PROVIDER_KEYS,
  providerCredentials,
  readEnvFile,
  refreshReadme,
  stripeCredentials,
  writeEnvFile,
  type SecretsEnv,
} from "./selfhost/secrets.ts";

const { values: flags } = parseArgs({
  options: {
    host: { type: "string" },
    prefix: { type: "string" },
    env: { type: "string", default: "prod" },
    plan: { type: "boolean", default: false },
    config: { type: "string" },
    instance: { type: "string" },
    "secrets-dir": { type: "string" },
    acceptance: { type: "boolean", default: false },
    namespace: { type: "string", default: "3001" },
    "rotate-key": { type: "string", multiple: true, default: [] },
    remove: { type: "boolean", default: false },
    confirm: { type: "string" },
  },
});

/** An R2 lifecycle rule, in the API's shape. */
interface LifecycleRule {
  id: string;
  enabled: boolean;
  conditions: { prefix: string };
  deleteObjectsTransition?: { condition: { type: "Age"; maxAge: number } };
  abortMultipartUploadsTransition?: {
    condition: { type: "Age"; maxAge: number };
  };
}
/** A rule that deletes objects under `prefix` once they're `maxAge` seconds old. */
const expire = (id: string, prefix: string, maxAge: number): LifecycleRule => ({
  id,
  enabled: true,
  conditions: { prefix },
  deleteObjectsTransition: { condition: { type: "Age", maxAge } },
});
/** A rule that aborts multipart uploads left incomplete for `maxAge` seconds. */
const abortMultipart = (id: string, maxAge: number): LifecycleRule => ({
  id,
  enabled: true,
  conditions: { prefix: "" },
  abortMultipartUploadsTransition: { condition: { type: "Age", maxAge } },
});

const say = (s = "") => process.stdout.write(`${s}\n`);
const step = (s: string) => say(`\n▸ ${s}`);
const fail: (msg: string) => never = (msg) => {
  process.stderr.write(`\n✗ ${msg}\n`);
  process.exit(1);
};

const host = (flags.host ?? "").toLowerCase();
if (!validHost(host)) fail("--host <hostname> names the instance.");
const prefix = flags.prefix ?? "";
if (!/^[a-z][a-z0-9-]{0,20}$/.test(prefix))
  fail("--prefix <name>: lowercase letters, digits and dashes.");

// --remove: the instance down whole (scripts/selfhost/remove.ts). It needs no secrets or settings,
// only the account, which it finds as a deploy does, through the host's zone.
if (flags.remove) {
  const remove = flags.confirm === prefix;
  if (flags.confirm !== undefined && !remove)
    fail(
      `--confirm names the prefix being removed: --confirm ${prefix}. It was ${flags.confirm}.`,
    );
  const cf = realCf();
  const zone = await zoneOf(host, (name) =>
    cf
      .run(["zones", "list", "--name", name])
      .then((r) =>
        r.code === 0
          ? jsonOf<Zone[]>(r, "cf zones list")
          : fail(`cf zones list failed:\n${said(r)}`),
      ),
  );
  if (zone === undefined)
    fail(
      `cf's profile (${authProfile()}) reaches no zone that holds ${host}, so it can't tell which account to remove ${prefix} from.`,
    );
  cf.setAccount(zone.account.id);
  step(
    remove
      ? `Removing the instance with prefix ${prefix}`
      : `What the instance with prefix ${prefix} has`,
  );
  let removal: Removal;
  try {
    removal = await removeInstance(prefix, remove, {
      run: (args) => cf.run(args),
      say,
    });
  } catch (e) {
    fail((e as Error).message);
  }
  if (removal.others.length > 0)
    say(
      `  left in place, another instance's (its prefix starts with ${prefix}-):\n    ${removal.others.join("\n    ")}`,
    );
  if (!remove) {
    say(
      removal.left.length === 0
        ? "\n  nothing to remove"
        : `\n  nothing was removed. To delete all of it, every repository and account included, with no way back but a backup:\n    pnpm selfhost --remove --host ${host} --prefix ${prefix} --confirm ${prefix}`,
    );
    process.exit(0);
  }
  if (removal.left.length > 0)
    fail(
      `these are still there; run the same command again:\n  ${removal.left.join("\n  ")}`,
    );
  step("Removed");
  say(
    `  ${prefix}'s Workers, domains and resources are gone. The secrets folder's files for it are yours to delete once nothing needs what they open; the container images stay, shared by the account's instances.`,
  );
  process.exit(0);
}
const env = flags.env as SecretsEnv;
if (!["prod", "staging"].includes(env)) fail("--env is prod or staging.");
const plan = flags.plan;
/** The instance's own repository (scripts/selfhost/instance-repo.ts), when --instance names it. */
const instanceRepo =
  flags.instance !== undefined ? resolve(flags.instance) : undefined;
/** A redeploy holding no secrets: the instance repository and no secrets folder. */
const secretless =
  instanceRepo !== undefined && flags["secrets-dir"] === undefined;
if (instanceRepo !== undefined && flags.config !== undefined)
  fail(
    `--config and --instance: the settings are the instance repository's ${CONFIG_FILE}. Give one or the other.`,
  );
if (secretless && flags["rotate-key"].length > 0)
  fail(
    "--rotate-key makes a key, which needs the secrets folder: give --secrets-dir, or leave --rotate-key out.",
  );
const configPath =
  instanceRepo !== undefined
    ? join(instanceRepo, CONFIG_FILE)
    : resolve(flags.config ?? join(root, "githost.config.jsonc"));

/** The instance repository's commit (12 characters), or undefined when it isn't a git checkout. */
const repoCommit = (dir: string): string | undefined => {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  return r.status === 0 ? r.stdout.trim().slice(0, 12) : undefined;
};
/** public.json and the settings file, where they aren't as committed in `dir`. */
const repoUncommitted = (dir: string): string[] =>
  uncommitted(
    execFileSync(
      "git",
      ["-C", dir, "status", "--porcelain", "--", PUBLIC_FILE, CONFIG_FILE],
      { encoding: "utf8" },
    ),
  );
/** public.json, read from the instance repository without the secrets folder; else undefined. */
let publicFile: PublicFile | undefined;
if (instanceRepo !== undefined) {
  const at = repoCommit(instanceRepo);
  if (secretless) {
    if (at === undefined)
      fail(
        `--instance ${instanceRepo} isn't a git checkout: a deploy without secrets reads the instance repository's committed files.`,
      );
    const dirty = repoUncommitted(instanceRepo);
    if (dirty.length > 0)
      fail(
        `${instanceRepo} has changes not committed to ${dirty.join(", ")}: a deploy without secrets reads what's committed. Commit or discard them, then rerun.`,
      );
    const path = join(instanceRepo, PUBLIC_FILE);
    if (!existsSync(path))
      fail(
        `${path} isn't there: the operator's deploy (--secrets-dir … --instance ${instanceRepo}) writes it.`,
      );
    try {
      publicFile = parsePublicFile(readFileSync(path, "utf8"), path);
    } catch (e) {
      fail((e as Error).message);
    }
    if (publicFile.host !== host)
      fail(`${path} is ${publicFile.host}'s, not ${host}'s.`);
  }
  say(
    `instance repository ${instanceRepo} at ${at ?? "(not a git checkout)"}${secretless ? ": no secrets on this machine; each Worker keeps the ones Cloudflare has" : ""}`,
  );
}
const cfg = loadConfig(configPath);
const nsBase = Number(flags.namespace);
if (!Number.isInteger(nsBase) || nsBase < 1)
  fail("--namespace: a positive whole number.");

/** githost's resource names are `githost-<x>`; this instance's are `<prefix>-<x>`. */
const rn = (name: string): string =>
  name.startsWith("githost-") ? `${prefix}-${name.slice(8)}` : name;
const workerName = (role: Role) => `${prefix}-${role}`;
const HOSTS: Partial<Record<Role, string>> = {
  web: host,
  api: `api.${host}`,
  mcp: `mcp.${host}`,
};

/** A sign-in provider that's on, with its credentials (the secrets folder's auth file). */
type Provider = Extract<
  ReturnType<typeof providerCredentials>,
  { on: unknown }
>["on"][number];
/** The operator's deploy: the secrets folder, and what it read there before anything is created. */
interface Operator {
  secretsDir: string;
  keptFile: string;
  authFile: string;
  providers: Provider[];
  /** Stripe's two secrets, or none (billing off). */
  stripe: Record<string, string>;
}

/** The secrets folder's files, read before anything is created; fails on what can't be used. */
const readOperator = (): Operator => {
  const secretsDir = resolve(flags["secrets-dir"] ?? defaultSecretsDir());
  if (inside(secretsDir, root))
    fail(`--secrets-dir ${secretsDir} is inside the checkout.`);
  const authFile = join(secretsDir, envFileName("auth", env));
  // Read before anything is created: an instance with no way to sign in can't be claimed.
  const creds = providerCredentials(authFile);
  if ("error" in creds) fail(creds.error);
  if (creds.on.length === 0)
    fail(
      `no sign-in provider: put one's client id and secret in ${authFile} (GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, say; docs/selfhost/signin.md), then rerun.`,
    );
  // Stripe's secrets ride in the same file: auth declares them, and a half pair is refused here,
  // before anything is made, rather than deployed as billing that can never turn on.
  const stripe = stripeCredentials(authFile);
  if ("error" in stripe) fail(stripe.error);
  return {
    secretsDir,
    keptFile: join(secretsDir, envFileName("system", env)),
    authFile,
    providers: creds.on,
    stripe: stripe.values,
  };
};
const operator = secretless ? undefined : readOperator();

/**
 * The providers' settings that aren't credentials, as auth's vars (githost.config.jsonc,
 * `signin`), for the providers that are on (`on`: their ids).
 */
const signinVarsFor = (on: readonly string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  if (cfg.signin?.github?.url !== undefined)
    out.AUTH_GITHUB_URL = cfg.signin.github.url;
  if (on.includes("oidc")) {
    const { issuer = "", name = "" } = cfg.signin?.oidc ?? {};
    if (issuer === "")
      fail(
        `OIDC sign-in needs its issuer: "signin": { "oidc": { "issuer": "https://…", "name": "…" } } in ${configPath}.`,
      );
    out.AUTH_OIDC_ISSUER = issuer;
    out.AUTH_OIDC_NAME = name;
  }
  return out;
};
// The operator's providers are known now, so a missing issuer stops the deploy before anything
// is created; without the secrets folder they're known once the live auth Worker is read.
let signinVars: Record<string, string> =
  operator !== undefined
    ? signinVarsFor(operator.providers.map((c) => c.keys.id))
    : {};

const busy = takeCheckout(
  join(root, ".cloudflare", "selfhost-system.lock"),
  `the ${plan ? "plan" : "deploy"} of ${host}`,
);
if (busy !== null)
  fail(
    `this checkout is busy with ${busy}. Two runs would mix their builds: wait for it, or use another checkout.`,
  );

// ---- 1. Account ----

step("Cloudflare account");
const cf = realCf();
const run = (args: string[], opts?: RunOptions): Promise<CfResult> =>
  cf.run(args, opts);
const must = async (args: string[], opts?: RunOptions): Promise<CfResult> => {
  const r = await run(args, opts);
  if (r.code !== 0) fail(`cf ${args.join(" ")} failed:\n${said(r)}`);
  return r;
};
const mustJson = async <T>(args: string[]): Promise<T> =>
  jsonOf<T>(await must(args), `cf ${args.join(" ")}`);
const zone = await zoneOf(host, (name) =>
  mustJson<Zone[]>(["zones", "list", "--name", name]),
);
if (zone === undefined)
  fail(
    `cf's profile (${authProfile()}) reaches no zone that holds ${host}. Add the domain to your Cloudflare account, or sign the profile in to the account that has it: cf auth create ${authProfile()}`,
  );
const zoneName = zone.name;
const accountId = zone.account.id;
if (cfg.accountId !== undefined && cfg.accountId !== accountId)
  fail(
    `${relative(root, configPath)} names another account than the one holding ${zoneName}.`,
  );
cf.setAccount(accountId);
say(
  `  the account holding ${zoneName}; instance ${host}, prefix ${prefix}${plan ? " (plan: nothing is created or uploaded)" : ""}`,
);

const created: string[] = [];
const create = async (
  what: string,
  args: string[],
): Promise<CfResult | undefined> => {
  if (plan) {
    say(`  would create ${what}`);
    return undefined;
  }
  const r = await must(args);
  created.push(what);
  say(`  created ${what}`);
  return r;
};

// ---- 2. Resources ----

const prod: Record<Role, WorkerResources> = Object.fromEntries(
  WORKERS.map((w) => [w.role, RESOURCES[w.role]("production")]),
) as Record<Role, WorkerResources>;
const roleDir = (role: Role) =>
  join(root, WORKERS.find((w) => w.role === role)!.dir);

step("D1 databases");
const d1Ids: Record<string, string> = {};
const d1s: { role: Role; name: string; migrations: string }[] = [];
for (const w of WORKERS)
  for (const d of prod[w.role].d1)
    d1s.push({
      role: w.role,
      name: rn(d.name),
      migrations: resolve(roleDir(w.role), d.migrationsDir),
    });
// The first deploy (no database yet) must not take over a name something else answers at.
const anyD1 = d1s[0]?.name ?? fail("no Worker declares a database");
const first = !(
  await mustJson<{ name: string }[]>(["d1", "list", "--name", anyD1])
).some((x) => x.name === anyD1);
if (first) {
  const taken = await takenHosts(
    [host, `www.${host}`, `api.${host}`, `mcp.${host}`],
    (name) =>
      mustJson<DnsRecord[]>([
        "dns",
        "records",
        "list",
        "--zone",
        zoneName,
        "--name-exact",
        name,
      ]),
  );
  if (taken.length > 0)
    fail(
      `these names already have DNS records, and a deploy would replace them:\n  ${taken.join("\n  ")}\nChoose another --host, or, if nothing needs them, delete them in the Cloudflare dashboard (${zoneName} › DNS › Records) and rerun.`,
    );
}
for (const d of d1s) {
  const have = (
    await mustJson<{ uuid: string; name: string }[]>([
      "d1",
      "list",
      "--name",
      d.name,
    ])
  ).find((x) => x.name === d.name);
  if (have !== undefined) {
    d1Ids[d.name] = have.uuid;
    say(`  ${d.name} (${d.role}): exists`);
  } else {
    const r = await create(`D1 ${d.name}`, ["d1", "create", "--name", d.name]);
    d1Ids[d.name] =
      r === undefined
        ? "00000000-0000-0000-0000-000000000000"
        : jsonOf<{ uuid: string }>(r, "cf d1 create").uuid;
  }
}

step("R2 buckets");
const buckets = [
  ...new Set(WORKERS.flatMap((w) => prod[w.role].r2.map((b) => rn(b.name)))),
];
const newBuckets = new Set<string>();
for (const b of buckets) {
  const r = await run(["r2", "buckets", "get", b]);
  if (r.code === 0) say(`  ${b}: exists`);
  else if (isNotFound(r)) {
    await create(`R2 ${b}`, ["r2", "buckets", "create", "--name", b]);
    newBuckets.add(b);
  } else fail(`cf r2 buckets get ${b} failed:\n${said(r)}`);
}

// The packs bucket's lifecycle rules: the backstop for what githost writes and doesn't delete
// itself. The engine and the repository objects delete what they write once it's used, and abort
// the uploads they start; these catch what that misses, such as a deleted repository's uploads.
// The bucket's rules are one document, so read it, add or fix githost's own, and keep the rest.
const packsName = prod.engine.r2.find((b) => b.binding === "packs")?.name;
if (packsName !== undefined) {
  const bucket = rn(packsName);
  const day = 86400;
  const want: LifecycleRule[] = [
    // Archives the engine builds (apps/engine/src/packstore.ts), a cache it rebuilds, and an import's
    // object whose delete failed. A fetch's pack is streamed and never stored here.
    expire("expire-fetch-tmp", "tmp/", 1 * day),
    // CI's logs, logs ZIPs, artifacts and caches (`ci/<repo>/…`) past the longest retention a
    // repository may set (MAX_RETENTION_DAYS, 90) that a missed sweep left behind. A cache entry
    // made longer ago than this goes too, used or not, and the next restore misses.
    expire("expire-ci", "ci/", 90 * day),
  ];
  // In a plan, a bucket that doesn't exist yet has only R2's default: a rule that aborts
  // incomplete multipart uploads after 7 days.
  const rules: LifecycleRule[] =
    plan && newBuckets.has(bucket)
      ? [abortMultipart("Default Multipart Abort Rule", 7 * day)]
      : ((
          await mustJson<{ rules?: LifecycleRule[] }>([
            "r2",
            "buckets",
            "lifecycle",
            "get",
            bucket,
          ])
        ).rules ?? []);
  // Imports, restores, artifacts, caches and the engine upload in parts. Each upload's owner aborts
  // it once it fails or is abandoned (docs/selfhost/deploy.md); this rule is the backstop for an
  // abort R2 refused. Put one back if it's gone.
  if (!rules.some((r) => r.abortMultipartUploadsTransition !== undefined))
    want.push(abortMultipart("abort-multipart", 7 * day));
  const same = (x: LifecycleRule, y: LifecycleRule) =>
    JSON.stringify(x) === JSON.stringify(y);
  const changed = want.filter(
    (w) => !rules.some((r) => r.id === w.id && same(r, w)),
  );
  if (changed.length === 0) say(`  ${bucket} lifecycle: as it should be`);
  else if (plan)
    say(
      `  would set ${bucket} lifecycle ${changed.map((w) => w.id).join(", ")}`,
    );
  else {
    const next = [
      ...rules.filter((r) => !want.some((w) => w.id === r.id)),
      ...want,
    ];
    await must([
      "r2",
      "buckets",
      "lifecycle",
      "replace",
      bucket,
      "--rules",
      JSON.stringify(next),
      "--force",
    ]);
    for (const w of changed) created.push(`R2 lifecycle ${w.id}`);
    say(`  ${bucket} lifecycle: set ${changed.map((w) => w.id).join(", ")}`);
  }
  say(
    "  rules: tmp/ after 1 day, ci/ after 90 days, incomplete multipart uploads after 7 days",
  );
}

step("KV namespaces");
const kvIds: Record<string, string> = {};
const haveKv = new Map<string, string>();
for (let page = 1; ; page++) {
  const batch = await mustJson<{ id: string; title: string }[]>([
    "kv",
    "namespaces",
    "list",
    "--page",
    String(page),
    "--per-page",
    "100",
  ]);
  for (const k of batch) haveKv.set(k.title, k.id);
  if (batch.length < 100) break;
}
for (const w of WORKERS)
  for (const k of prod[w.role].kv) {
    const name = rn(k.name);
    const have = haveKv.get(name);
    if (have !== undefined) {
      kvIds[name] = have;
      say(`  ${name}: exists`);
      continue;
    }
    const r = await create(`KV ${name}`, [
      "kv",
      "namespaces",
      "create",
      "--title",
      name,
    ]);
    kvIds[name] =
      r === undefined
        ? "0".repeat(32)
        : jsonOf<{ id: string }>(r, "cf kv namespaces create").id;
  }

step("Queues");
const queueNames = new Set<string>();
for (const w of WORKERS) {
  const q = prod[w.role].queues;
  for (const p of q.producers) queueNames.add(rn(p.queue));
  for (const c of q.consumers) {
    queueNames.add(rn(c.queue));
    if (c.deadLetterQueue !== undefined) queueNames.add(rn(c.deadLetterQueue));
  }
}
const haveQueues = new Set<string>();
for (let page = 1; ; page++) {
  const batch = await mustJson<{ queue_name: string }[]>([
    "queues",
    "list",
    "--page",
    String(page),
    "--per-page",
    "100",
  ]);
  for (const q of batch) haveQueues.add(q.queue_name);
  if (batch.length < 100) break;
}
let queuesExisting = 0;
for (const q of [...queueNames].sort())
  if (haveQueues.has(q)) queuesExisting++;
  else await create(`queue ${q}`, ["queues", "create", "--queue-name", q]);
say(`  ${queueNames.size} queues; ${queuesExisting} existed`);

step("Container images (pinned by digest)");
// Asked once: without Docker, an image the registry hasn't got stops the run rather than being
// built, and the registry credential needn't push.
const hasDocker =
  spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
/** Why an image the registry hasn't got can't be built on this machine. */
const noDocker = (key: string, tag: string): string =>
  `${key} image ${tag} isn't in the registry and this machine has no Docker: build it in CI (images.yml) first`;
const REG = "registry.cloudflare.com";
const regCreds = await mustJson<{ username?: string; password: string }>([
  "containers",
  "registries",
  "credentials",
  "generate",
  REG,
  "--expiration-minutes",
  "60",
  "--permissions",
  "pull",
  ...(plan || !hasDocker ? [] : ["--permissions", "push"]),
]);
const reg = registry(`https://${REG}`, {
  auth: { basic: `${regCreds.username ?? "v1"}:${regCreds.password}` },
});
const images: Record<string, string> = {};
/** What would stop the deploy this plan stands for, said once the plan has built everything. */
const planStops: string[] = [];
for (const w of WORKERS)
  for (const c of prod[w.role].containers) {
    const dockerfile = relative(root, resolve(roleDir(w.role), c.dockerfile));
    const tag = imageTag(dockerfile);
    const repo = `${accountId}/githost-${c.key}`;
    let m = await reg.manifest(repo, tag);
    if (m === null && plan) {
      images[c.key] = `${REG}/${repo}@sha256:${"0".repeat(64)}`;
      say(
        `  ${c.key} ${tag}: not in the registry: a deploy builds it here with Docker and pushes it`,
      );
      const problem = hasDocker ? buildProblem(dockerfile) : noDocker(c.key, tag);
      if (problem !== null) planStops.push(`${c.key}'s image: ${problem}`);
      continue;
    }
    if (m === null && !hasDocker) fail(noDocker(c.key, tag));
    if (m === null) {
      say(
        `  ${c.key} ${tag}: not in the registry; building it (linux/amd64; the first build takes a while)`,
      );
      const problem = buildAndPush({
        dockerfile,
        name: `${REG}/${repo}:${tag}`,
        registry: REG,
        user: regCreds.username ?? "v1",
        password: regCreds.password,
      });
      if (problem !== null) fail(`${c.key}: ${problem}`);
      m = await reg.manifest(repo, tag);
      if (m === null)
        fail(`${c.key} ${tag} isn't in the registry after its push.`);
    }
    images[c.key] = `${REG}/${repo}@${m.digest}`;
    say(`  ${c.key} ${tag} @${m.digest.slice(0, 19)}…`);
  }

// ---- 3. Secrets ----

step("Secrets");
mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
chmodSync(secretsDir, 0o700);
const kept = readEnvFile(keptFile);
if (kept.HOST !== undefined && kept.HOST !== host)
  fail(`${keptFile} is ${kept.HOST}'s, not ${host}'s.`);
// Made once and kept: a rerun reuses every key, since a new one breaks what the old one made (a
// new VAPID pair unsubscribes every device, a new DATA_KEYS can't open stored secrets). A key the
// kept set predates (one makeKeys added later) is made now and kept from here on.
const fresh = makeKeys();
const keptKeys =
  kept.KEYSET !== undefined ? (JSON.parse(kept.KEYSET) as KeySet) : undefined;
let keys: RotatingKeySet =
  keptKeys === undefined
    ? fresh
    : { ...keptKeys, shared: { ...fresh.shared, ...keptKeys.shared } };
for (const ring of flags["rotate-key"]) {
  if (!isRotatingRing(ring))
    fail(
      `--rotate-key ${ring}: principal, or an issuer (${ISSUER_NAMES.join(", ")})`,
    );
  if (keptKeys === undefined)
    fail(
      `--rotate-key ${ring}: this instance has no kept keys yet; deploy it first`,
    );
  try {
    const step = rotateKey(keys, ring, Date.now());
    keys = step.keys;
    say(`  ${step.did}`);
    say(`  next: ${step.next}`);
  } catch (e) {
    fail(`--rotate-key ${ring}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const added =
  keptKeys === undefined
    ? []
    : Object.keys(fresh.shared).filter((k) => !(k in keptKeys.shared));
if (added.length > 0)
  say(`  keys made now, kept from here on: ${added.join(", ")}`);
const own: Record<string, string> = {
  ADMIN_CLAIM: kept.ADMIN_CLAIM ?? randomBytes(24).toString("base64url"),
  ...(flags.acceptance
    ? {
        ACCEPTANCE_TOKEN:
          kept.ACCEPTANCE_TOKEN ?? randomBytes(32).toString("hex"),
      }
    : {}),
};
for (const c of creds.on) {
  own[c.keys.clientId] = c.id;
  own[c.keys.clientSecret] = c.secret;
}
say(
  `  sign-in: ${creds.on.map((c) => c.keys.id).join(", ")} (from ${envFileName("auth", env)})`,
);
// Given to every Worker that declares them (auth), as the providers' are; never kept in the
// system file, since the operator's file is already their copy.
Object.assign(own, stripe.values);
say(
  `  billing: ${Object.keys(stripe.values).length > 0 ? `Stripe's secrets (from ${envFileName("auth", env)})` : "off (no Stripe secrets)"}`,
);

// R2's S3 credentials for the packs bucket: a bucket-scoped API token, its id and the SHA-256 of
// its value (R2's S3 secret). Made once and kept; the value never leaves this process.
const packs = prod.engine.r2.find((b) => b.binding === "packs");
const packsBucket = packs !== undefined ? rn(packs.name) : undefined;
if (packsBucket !== undefined) {
  const tokenName = `${packsBucket}-s3`;
  const ours = (
    await mustJson<{ id: string; name: string }[]>([
      "accounts",
      "tokens",
      "list",
    ])
  ).filter((t) => t.name === tokenName);
  if (
    kept.R2_ACCESS_KEY_ID !== undefined &&
    kept.R2_SECRET_ACCESS_KEY !== undefined &&
    ours.some((t) => t.id === kept.R2_ACCESS_KEY_ID)
  ) {
    own.R2_ACCESS_KEY_ID = kept.R2_ACCESS_KEY_ID;
    own.R2_SECRET_ACCESS_KEY = kept.R2_SECRET_ACCESS_KEY;
    say(`  R2 S3 credentials: the kept token ${tokenName}`);
  } else if (plan) say(`  would create the API token ${tokenName}`);
  else {
    const r = await must([
      "accounts",
      "tokens",
      "create",
      "--name",
      tokenName,
      "--policies",
      JSON.stringify([
        {
          effect: "allow",
          // Workers R2 Storage Bucket Item Write: read, write and list objects; nothing else.
          permission_groups: [{ id: "2efd5506f9c8494dacb1fa10a3e7d5b6" }],
          resources: {
            [`com.cloudflare.edge.r2.bucket.${accountId}_default_${packsBucket}`]:
              "*",
          },
        },
      ]),
    ]);
    let t: { id?: unknown; value?: unknown } = {};
    try {
      t = JSON.parse(r.stdout) as typeof t;
    } catch {
      // Reported below, without the output.
    }
    if (typeof t.id !== "string" || typeof t.value !== "string")
      fail(
        `cf accounts tokens create (${tokenName}) printed no token id and value.`,
      );
    own.R2_ACCESS_KEY_ID = t.id;
    own.R2_SECRET_ACCESS_KEY = createHash("sha256")
      .update(t.value)
      .digest("hex");
    created.push(`API token ${tokenName}`);
    say(`  created the API token ${tokenName}`);
  }
}

/** Keep the key set and the instance's own values in the secrets folder. */
const keepAll = (): void => {
  const keepValues: Record<string, string> = {
    HOST: host,
    PREFIX: prefix,
    KEYSET: JSON.stringify(keys),
  };
  for (const k of [
    "ADMIN_CLAIM",
    "ACCEPTANCE_TOKEN",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
  ])
    if (own[k] !== undefined) keepValues[k] = own[k];
  writeEnvFile(keptFile, keepValues);
  refreshReadme(secretsDir);
};
if (!plan) {
  keepAll();
  say(`  kept in ${keptFile}`);
}

/** A secret's value for `role`, or undefined when this instance has none (left undeclared). */
const secretFor = (role: Role, name: string): string | undefined =>
  keyFor(keys, role, name) ?? own[name];

// ---- 4. The instance ----

step("Instance");
const workers: Partial<Record<Role, WorkerInstance>> = {};
const secretsByRole = new Map<Role, Record<string, string>>();
const NS: Record<string, number> = {
  AnonLimiter: 0,
  CredentialLimiter: 1,
  GitLimiter: 2,
  GitStartLimiter: 3,
  RawLimiter: 4,
};
/** What a deploy would leave a Worker without, or pointing at this machine; all said at once. */
const problems: string[] = [];
for (const w of WORKERS) {
  const r = prod[w.role];
  const secrets: Record<string, string> = {};
  for (const s of r.secrets) {
    const v = secretFor(w.role, s);
    if (v !== undefined && v !== "") secrets[s] = v;
  }
  secretsByRole.set(w.role, secrets);
  const vars: Record<string, string> = {};
  for (const name of Object.keys(r.vars)) {
    if (name === "MCP_ORIGIN") continue; // the config derives it from the instance's host
    const k = keyFor(keys, w.role, name);
    if (k !== undefined) vars[name] = k;
    else if (name === "PUBLIC_ORIGIN") vars[name] = `https://${host}`;
    else if (name === "RUNNER_GATEWAY") vars[name] = `https://${host}`;
    else if (name === "VAPID_SUBJECT") vars[name] = `https://${host}`;
    else if (name === "R2_S3_ENDPOINT")
      vars[name] = `https://${accountId}.r2.cloudflarestorage.com`;
    else if (name === "R2_BUCKET" && packsBucket !== undefined)
      vars[name] = packsBucket;
    else if (signinVars[name] !== undefined) vars[name] = signinVars[name]!;
    else if (cfg.vars?.[name] !== undefined) vars[name] = cfg.vars[name]!;
  }
  // A missing value would otherwise deploy and fail only when a request needs it.
  for (const p of secretProblems(r, new Set(Object.keys(secrets))))
    problems.push(`${workerName(w.role)}: ${p}`);
  for (const [name, declared] of Object.entries(r.vars)) {
    if (name === "MCP_ORIGIN") continue;
    const value = vars[name] ?? declared;
    if (/\/\/(localhost|127\.|\[::1\])/.test(value))
      problems.push(`${workerName(w.role)}: ${name} is ${value}`);
  }
  if (!plan) {
    for (const d of r.d1)
      if (d1Ids[rn(d.name)] === undefined)
        problems.push(`${workerName(w.role)}: no database ${rn(d.name)}`);
    for (const k of r.kv)
      if (kvIds[rn(k.name)] === undefined)
        problems.push(`${workerName(w.role)}: no namespace ${rn(k.name)}`);
    for (const c of r.containers)
      if (images[c.key] === undefined)
        problems.push(`${workerName(w.role)}: no image for ${rn(c.name)}`);
  }
  const resources: WorkerResources = {
    ...r,
    d1: r.d1.map((d) => ({ ...d, name: rn(d.name), id: d1Ids[rn(d.name)] })),
    r2: r.r2.map((b) => ({ ...b, name: rn(b.name) })),
    kv: r.kv.map((k) => ({ ...k, name: rn(k.name), id: kvIds[rn(k.name)] })),
    queues: {
      producers: r.queues.producers.map((p) => ({ ...p, queue: rn(p.queue) })),
      consumers: r.queues.consumers.map((c) => ({
        ...c,
        queue: rn(c.queue),
        ...(c.deadLetterQueue !== undefined
          ? { deadLetterQueue: rn(c.deadLetterQueue) }
          : {}),
      })),
    },
    containers: r.containers.map((c) => ({
      ...c,
      name: rn(c.name),
      image: images[c.key],
    })),
    ratelimits: r.ratelimits.map((l) => {
      const off = NS[l.binding];
      if (off === undefined)
        fail(`${w.role}: no namespace offset for rate limiter ${l.binding}`);
      return { ...l, namespaceId: String(nsBase + off) };
    }),
    // Only the secrets this instance gives: cf refuses one declared and neither had nor given.
    secrets: Object.keys(secrets),
  };
  workers[w.role] = {
    name: workerName(w.role),
    resources,
    vars,
    ...(HOSTS[w.role] !== undefined ? { host: HOSTS[w.role] } : {}),
  };
}
if (problems.length > 0)
  fail(`this deploy would be missing:\n  ${problems.join("\n  ")}`);
const instance: Instance = {
  host,
  workers,
};
const instanceDir = join(
  root,
  ".cloudflare",
  plan ? "selfhost-system-plan" : "selfhost-system",
  host,
);
mkdirSync(instanceDir, { recursive: true });
const instanceFile = join(instanceDir, "instance.json");
writeFileSync(instanceFile, JSON.stringify(instance, null, 2) + "\n");
say(`  ${relative(root, instanceFile)}`);
for (const w of WORKERS) {
  const names = Object.keys(secretsByRole.get(w.role) ?? {});
  say(
    `  ${workerName(w.role)}${HOSTS[w.role] !== undefined ? ` (${HOSTS[w.role]}${w.www === true ? `, www.${HOSTS[w.role]}` : ""})` : ""}: secrets ${names.length > 0 ? names.join(", ") : "none"}`,
  );
}

// Leaves first: each Worker after every Worker it binds in production.
const order: Role[] = [];
const visit = (role: Role, path: Role[]) => {
  if (order.includes(role)) return;
  if (path.includes(role))
    fail(`binding cycle: ${[...path, role].join(" → ")}`);
  const spec = WORKERS.find((w) => w.role === role)!;
  for (const e of edgesIn(spec, "production")) visit(e.to, [...path, role]);
  order.push(role);
};
for (const w of WORKERS) visit(w.role, []);
say(`  order: ${order.map(workerName).join(" → ")}`);

// ---- 5. Migrations and deploy ----

// Every Worker is built before anything is uploaded, so one that doesn't build leaves the instance
// as it was.
step("Build every Worker for the instance");
// The wasm git and repo load is staged output that `cf build` bundles as it finds it: left from an
// earlier checkout, its answers don't fit this one's TypeScript, and every push is refused.
const unlock = await lock();
try {
  await buildWasm();
} catch (e) {
  fail(
    `the wasm modules didn't build (Rust's stable toolchain with the wasm32-unknown-unknown target builds them): ${(e as Error).message}`,
  );
} finally {
  unlock();
}
for (const role of order) {
  const r = await run(["build", "--mode", "production"], {
    cwd: roleDir(role),
    env: { [INSTANCE_ENV]: instanceFile },
  });
  if (r.code !== 0) fail(`cf build (${role}) failed:\n${said(r)}`);
  say(`  ${workerName(role)}: built`);
}

// Cloudflare checks each upload against what's live at that moment, and a refusal partway leaves the
// instance on two releases. So walk the uploads first, from what's live (scripts/selfhost/drops.ts).
step("Each upload against what's live");
const liveShapes = new Map<string, Shape>();
const plannedShapes = new Map<string, Shape>();
for (const role of order) {
  const name = workerName(role);
  let now: Shape | undefined;
  try {
    now = await readLive(run, name);
  } catch (e) {
    fail(`couldn't read what ${name} serves: ${(e as Error).message}`);
  }
  if (now !== undefined) liveShapes.set(name, now);
  const built = join(
    roleDir(role),
    ".cloudflare/output/v1/workers/default/worker.config.json",
  );
  if (!existsSync(built))
    fail(`${name}'s build left no ${relative(root, built)} to check.`);
  plannedShapes.set(
    name,
    builtShape(name, JSON.parse(readFileSync(built, "utf8")) as BuiltConfig),
  );
}
const refused = uploadProblems(
  order.map(workerName),
  liveShapes,
  plannedShapes,
);
if (refused.length > 0) {
  if (plan) planStops.push(...refused);
  else
    fail(
      `nothing was uploaded, but Cloudflare would refuse an upload partway:\n  ${refused.join("\n  ")}`,
    );
} else
  say(
    `  every upload goes through: ${liveShapes.size} of ${order.length} Workers live, no Durable Object class dropped while bound`,
  );
if (plan) {
  if (planStops.length > 0)
    fail(
      `nothing was created or uploaded, but the deploy would stop:\n  ${planStops.join("\n  ")}`,
    );
  step("Plan complete");
  say("  nothing was created or uploaded");
  process.exit(0);
}

step("D1 migrations");
for (const d of d1s) {
  if (!existsSync(d.migrations)) {
    say(`  ${d.name}: no migrations directory`);
    continue;
  }
  const r = await must([
    "d1",
    "migrations",
    "apply",
    d1Ids[d.name]!,
    "--dir",
    d.migrations,
  ]);
  say(`  ${d.name}: ${said(r).trim().split("\n").at(-1) ?? "applied"}`);
}

step("Deploy");
// Each version carries the commit it's from, so what serves afterwards can be checked against it.
const commit = ((): string => {
  const at = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return `${at(["rev-parse", "--short=12", "HEAD"])}${at(["status", "--porcelain"]) !== "" ? "-dirty" : ""}`;
})();
const deployStart = new Date().toISOString();
const uploadDir = mkdtempSync(join(tmpdir(), "githost-selfhost-system-"));
process.on("exit", () => rmSync(uploadDir, { recursive: true, force: true }));
const logs = join(root, ".cloudflare/logs");
mkdirSync(logs, { recursive: true });
const deployed = await deployInOrder(
  order.map((role) => {
    const secretsFile = join(uploadDir, `${role}.json`);
    writeFileSync(secretsFile, JSON.stringify(secretsByRole.get(role) ?? {}), {
      mode: 0o600,
    });
    return {
      dir: roleDir(role),
      worker: workerName(role),
      instance: instanceFile,
      prebuilt: true,
      secretsFile,
      tag: commit,
    };
  }),
  {
    deploy: (d) => cf.deploy(d),
    say,
    keep: (worker, r) => {
      const at = new Date().toISOString().replace(/[:.]/g, "-");
      const logFile = join(logs, `${worker}-${at}.log`);
      writeFileSync(logFile, `${r.stdout}\n---- stderr ----\n${r.stderr}`);
      return relative(root, logFile);
    },
  },
);
if (deployed !== null) fail(deployed);
rmSync(uploadDir, { recursive: true, force: true });

step("Every Worker on this version");
const serving = await Promise.all(
  order.map((role) => readServing(run, workerName(role))),
);
const notServing = servingProblems(serving, commit, deployStart);
if (notServing.length > 0)
  fail(
    [
      `the deploy finished, but not every Worker serves ${commit}:`,
      ...notServing.map((p) => `  ${p}`),
      "Its Workers read each other's seals, and on two versions they may not. Run the same command again.",
    ].join("\n"),
  );
say(`  ${order.length} Workers, each wholly on ${commit}`);
// A rotation's step counts from here, when every Worker carries it, not from when it was kept.
const confirmedNow = confirmRotations(keys, Date.now());
if (confirmedNow.confirmed.length > 0) {
  keys = confirmedNow.keys;
  keepAll();
  say(
    `  key rotation confirmed for ${confirmedNow.confirmed.join(", ")}: its next step counts from now`,
  );
}
// That's what Cloudflare reports, not what every request meets: for some minutes yet, isolates and
// Durable Objects still on the earlier code answer beside the new. A busy object is the last to go,
// so the deploy asks the busiest ones, the organizations' Tenants, which code they run, through web
// (serving.ts waitForObjects), and waits until they run this commit. Only versions that read each
// other's seals and wire keep the rest of that window from failing requests.
step("Busy objects on this version");
const directoryDb = prod.repo.d1.find((d) => d.binding === "directory");
if (directoryDb === undefined) fail("repo declares no directory database");
const orgTenants = orgTenantsOf(
  await mustJson<unknown>([
    "d1",
    "query",
    d1Ids[rn(directoryDb.name)]!,
    "--sql",
    ORG_TENANTS_SQL,
  ]),
);
if (orgTenants.length === 0) say("  no organization yet: nothing to wait for");
else {
  say(
    `  waiting until web and ${orgTenants.length} organization Tenant${orgTenants.length === 1 ? "" : "s"} run ${commit} (at most 10 minutes)`,
  );
  const behindNow = await waitForObjects({
    host,
    tag: commit,
    tenants: orgTenants,
    say,
  });
  if (behindNow.length > 0)
    fail(
      [
        `every Worker serves ${commit}, but after 10 minutes these objects still answer on earlier code:`,
        ...behindNow.map((p) => `  ${p}`),
        "Requests to them can fail on routes only this commit has. Check the repo Worker's logs; running the same command again deploys and waits again.",
      ].join("\n"),
    );
}
say(
  "  (for some minutes, the earlier code may still answer some requests beside it)",
);

step("Done");
say(`  created: ${created.length > 0 ? created.join(", ") : "nothing new"}`);
say(`  https://${host} (api.${host}, mcp.${host})`);
// Once someone has claimed the instance, the page says so (410) and the link does nothing. A page that
// can't be reached yet (a new hostname's certificate takes minutes) is a new instance's.
const claimPage = `https://${host}/join/claim`;
const claimed = await fetch(claimPage, { signal: AbortSignal.timeout(20_000) })
  .then((r) => r.status === 410)
  .catch(() => false);
say(
  claimed
    ? "  it has its administrator"
    : `\n  Claim the first administrator account (one use; anyone with this link can claim it). A new hostname\n  can take some minutes to answer, while Cloudflare makes its certificate:\n  ${claimPage}?code=${own.ADMIN_CLAIM}`,
);
