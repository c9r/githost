#!/usr/bin/env node
// `pnpm selfhost`: provision and deploy a githost instance on your own Cloudflare account, or
// upgrade it. docs/selfhost/index.md is the guide; this is the command it runs.
//
//   pnpm selfhost [--host git.example.com] [--account <id>] [--prefix githost]
//                 [--images prebuilt|docker] [--image-source ghcr.io/<owner>]
//                 [--acceptance | --no-acceptance] [--new-claim] [--rotate NAME]... [--dry-run]
//                 [--deployed <tag>]   (what an instance runs, when it predates the version record)
//                 [--prune [--yes]]    (delete the D1 databases and queues this release no longer uses)
//                 [--accept-reserved]  (deploy although accounts hold logins this release reserves)
//                 [--secrets-dir DIR]  (where the instance's secret values are kept, outside the checkout;
//                                       default ~/.config/githost/secrets/<hostname>)
//
// Every step finds what exists before creating anything, so rerunning is safe, and rerunning after
// `git pull` is the upgrade. It talks to Cloudflare only through `cf` (scripts/selfhost/cf.ts).
// It names no Worker and no resource: the Workers are config/workers.ts's, and what each owns is
// its own resources.ts (scripts/selfhost/render.ts reads both), so a Worker, a database or a
// binding added there is provisioned, built and deployed, in the right order, on the next run.
// In order:
//   1. the instance's settings (githost.config.jsonc: asked for once, then read)
//   2. the Cloudflare account (cf auth whoami), and the version the instance runs: refuses to go
//      past a required stop it hasn't run (scripts/selfhost/stops.ts), or over accounts whose
//      logins this release reserves (scripts/selfhost/reserved.ts); then the preflight, read-only
//      (scripts/selfhost/preflight.ts): refuses uncommitted changes to tracked files, an account
//      without R2, and a first deploy onto a hostname that already has a DNS record; warns off a
//      release tag, or when a hostname's zone isn't on Cloudflare's nameservers
//   3. build what the Workers bundle: wire.wasm and the MCP views
//   4. D1 databases, R2 buckets and their lifecycle rules, KV namespaces, queues
//   5. container images: CI's prebuilt images for this checkout, copied into the account's registry
//      and pinned by digest (or built with Docker, --images docker)
//   6. each Worker's secrets (scripts/selfhost/keys.ts makes them; the secrets folder keeps them),
//      the vars derived from them (the public keys), and the instance file every Worker's
//      cloudflare.config.ts reads (scripts/selfhost/instance.ts)
//   7. build every Worker for the instance; the order they deploy in is read from what each build
//      binds, leaves first (scripts/selfhost/order.ts: a cycle is refused); apply D1 migrations;
//      `cf deploy` each Worker in that order
//   8. record the version it deployed (in the instance's packs bucket), print the URL, the
//      first-admin claim link, and what to register with sign-in providers
//
// --dry-run runs all of it with the real `cf` against a stand-in for Cloudflare's API on loopback
// (scripts/selfhost/dry-api.ts) and a local stand-in registry, and deploys with `cf deploy
// --dry-run`, which checks each built Worker: everything short of uploading. Its pretend account
// persists in .cloudflare/selfhost-dry-run.json, so a second dry run shows what a rerun would do
// (nothing new).
import { randomBytes } from "node:crypto";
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
import { WORKERS, edgesIn, workerSpec, type Role } from "../config/workers.ts";
import type { WorkerResources } from "../config/resources.ts";
import { parseArgs } from "node:util";
import {
  DEFAULTS,
  ask,
  askHidden,
  interactive,
  loadConfig,
  saveConfig,
  validHost,
  validPrefix,
  validPushSubject,
  type Config,
  type SigninConfig,
} from "./selfhost/config.ts";
import { KINDS, makeSecret, publicKeys, rotateRing } from "./selfhost/keys.ts";
import { BUILT, builtEdges, deployOrder } from "./selfhost/order.ts";
import { startRegistry } from "./selfhost/dry-registry.ts";
import {
  copyImage,
  dirtyInputs,
  imageTag,
  registry,
  root,
} from "./selfhost/images.ts";
import {
  hostOf,
  productionResources,
  provisionOf,
  renamer,
  resolveWorkers,
  signinVars,
  varsRefusal,
} from "./selfhost/render.ts";
import type { Instance } from "./selfhost/instance.ts";
import type { LifecycleRule } from "./selfhost/dry-api.ts";
import { INSTANCE_ENV } from "./selfhost/instance.ts";
import {
  defaultSecretsDir,
  inside,
  keepSecrets,
  loadSecrets,
} from "./selfhost/secrets.ts";
import {
  unused,
  usedBefore,
  usedBy,
  type DeployedRecord,
  type Names,
} from "./selfhost/prune.ts";
import {
  RECORD_KEY,
  REQUIRED_STOPS,
  checkStops,
  currentVersion,
  floorFor,
  gitIn,
  type Stop,
} from "./selfhost/stops.ts";
import {
  reservedQuery,
  reservedRefusal,
  reservedTaken,
  rowsOf,
} from "./selfhost/reserved.ts";
import {
  checkCheckout,
  checkHostname,
  checkR2,
  dnsLookup,
  findingLines,
  isR2NotEnabled,
} from "./selfhost/preflight.ts";
import { dryLookup } from "./selfhost/dry-api.ts";
import {
  dryCf,
  isNotFound,
  jsonOf,
  realCf,
  said,
  type CfResult,
  type RunOptions,
} from "./selfhost/cf.ts";

type Registry = Awaited<ReturnType<typeof startRegistry>>;

const CF_REGISTRY = "registry.cloudflare.com";

/** The bucket the deploy record lives in (the engine's packs: every instance has it). */
const RECORD_BUCKET = "githost-packs";

/** The D1 database whose accounts table holds the logins this release may reserve. */
const ACCOUNTS_DB = "directory";

/** R2 lifecycle rules, by bucket (docs/selfhost/deploy.md, "Packs" and "CI logs"). */
const LIFECYCLE: Record<
  string,
  { name: string; prefix: string; days: number }[]
> = {
  "githost-packs": [
    // Temporary fetch packs a failed response left behind.
    { name: "expire-fetch-tmp", prefix: "tmp/", days: 1 },
    // Live CI log parts, which nothing deletes by request (whole logs stay).
    { name: "expire-ci-live", prefix: "ci/live/", days: 7 },
  ],
};

/** What --rotate can replace: the keys that rotate in one deploy, the claim and the acceptance token. */
const ROTATABLE = [
  ...Object.entries(KINDS)
    .filter(([, k]) => k.noRotate === undefined)
    .map(([n]) => n),
  "ADMIN_CLAIM",
  "ACCEPTANCE_TOKEN",
];

/** Secrets the operator gives, when they use what needs them; never asked for (Stripe's). */
const OPTIONAL_GIVEN = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];

/** Sign-in providers: the config block, its client secret's name, its callback path. */
const PROVIDERS: {
  id: string;
  /** Whether its block names it (the config file may leave a setting out or empty: both read as unset). */
  configured: (s: SigninConfig | undefined) => boolean;
  secret: string;
}[] = [
  {
    id: "github",
    configured: (s) => (s?.github?.clientId ?? "") !== "",
    secret: "AUTH_GITHUB_CLIENT_SECRET",
  },
  {
    id: "google",
    configured: (s) => (s?.google?.clientId ?? "") !== "",
    secret: "AUTH_GOOGLE_CLIENT_SECRET",
  },
  {
    id: "oidc",
    configured: (s) =>
      (s?.oidc?.issuer ?? "") !== "" && (s?.oidc?.clientId ?? "") !== "",
    secret: "AUTH_OIDC_CLIENT_SECRET",
  },
];

const { values: flags } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    host: { type: "string" },
    account: { type: "string" },
    prefix: { type: "string" },
    images: { type: "string" },
    "image-source": { type: "string" },
    acceptance: { type: "boolean" },
    "new-claim": { type: "boolean", default: false },
    rotate: { type: "string", multiple: true, default: [] },
    config: { type: "string", default: join(root, "githost.config.jsonc") },
    // A dry run only (tests): Workers' resources as JSON, by role, in place of their resources.ts.
    resources: { type: "string" },
    state: {
      type: "string",
      default: join(root, ".cloudflare/selfhost-dry-run.json"),
    },
    "no-build": { type: "boolean", default: false },
    deployed: { type: "string" },
    prune: { type: "boolean", default: false },
    "accept-reserved": { type: "boolean", default: false },
    "secrets-dir": { type: "string" },
    yes: { type: "boolean", short: "y", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  // --no-acceptance turns the acceptance interface back off.
  allowNegative: true,
});

const dryRun = flags["dry-run"];
// The selfhost suite's quick runs (a dry run only): no Worker builds and no `cf deploy --dry-run`,
// each deploy recorded as if checked. Its first runs check both in full.
const quickDryRun =
  dryRun && process.env.GITHOST_SELFHOST_DEPLOY_CHECK === "skip";
const say = (s = "") => process.stdout.write(`${s}\n`);
const step = (s: string) => say(`\n▸ ${s}`);
const fail: (msg: string) => never = (msg) => {
  process.stderr.write(`\n✗ ${msg}\n`);
  process.exit(1);
};
/** A flag's or an environment variable's value; given empty (""), it reads as not given. */
const given = (v: string | undefined): string | undefined =>
  v === "" ? undefined : v;

if (flags.help) {
  const lines = readFileSync(new URL(import.meta.url), "utf8")
    .split("\n")
    .slice(1);
  say(
    lines
      .slice(
        0,
        lines.findIndex((l) => !l.startsWith("//")),
      )
      .map((l) => l.replace(/^\/\/ ?/, ""))
      .join("\n"),
  );
  process.exit(0);
}

// ---- 1. Settings ----

step(
  dryRun ? "Settings (dry run: nothing is created or uploaded)" : "Settings",
);
const cfg: Config = { ...DEFAULTS, ...loadConfig(flags.config) };
cfg.images = { ...DEFAULTS.images, ...cfg.images };
const hostFlag = given(flags.host),
  prefixFlag = given(flags.prefix),
  accountFlag = given(flags.account),
  imagesFlag = given(flags.images),
  sourceFlag = given(flags["image-source"]);
if (hostFlag !== undefined) cfg.host = hostFlag.toLowerCase();
if (prefixFlag !== undefined) cfg.prefix = prefixFlag;
if (accountFlag !== undefined) cfg.accountId = accountFlag;
if (imagesFlag !== undefined) cfg.images.from = imagesFlag;
if (sourceFlag !== undefined)
  cfg.images.source = sourceFlag.replace(/\/+$/, "");
if (flags.acceptance !== undefined) cfg.acceptance = flags.acceptance;
// The config file may leave the hostname and the account out or empty: both read as unset.
if (cfg.host === undefined || cfg.host === "") {
  if (!interactive())
    fail(
      "No hostname yet: pass --host git.example.com (the hostname people and agents will use; its domain must be on your Cloudflare account).",
    );
  say(
    "The hostname this instance answers on, e.g. git.example.com. Its domain must already be a zone on your Cloudflare account.",
  );
  cfg.host = (await ask("Hostname:")).toLowerCase();
}
if (!validHost(cfg.host))
  fail(
    `"${cfg.host}" isn't a hostname (e.g. git.example.com, no https:// or path).`,
  );
if (!validPrefix(cfg.prefix))
  fail(
    `prefix "${cfg.prefix}" must be lowercase letters, digits and dashes (2-32), starting with a letter.`,
  );
if (!["prebuilt", "docker"].includes(cfg.images.from))
  fail(`images.from must be "prebuilt" or "docker", not "${cfg.images.from}".`);
for (const k of flags.rotate) {
  const why = KINDS[k]?.noRotate;
  if (why !== undefined) fail(`--rotate ${k}: ${why}.`);
  if (!ROTATABLE.includes(k))
    fail(
      `--rotate ${k}: only ${ROTATABLE.join(", ")} (a provider's client secret comes from the provider: docs/selfhost/index.md, "Rotating secrets").`,
    );
}
if (flags.rotate.includes("ACCEPTANCE_TOKEN") && !cfg.acceptance)
  fail(
    "--rotate ACCEPTANCE_TOKEN: the acceptance interface is off (--acceptance turns it on).",
  );
const pushSubject = cfg.push?.subject ?? "";
if (pushSubject !== "" && !validPushSubject(pushSubject))
  fail(
    `push.subject "${pushSubject}" must be a mailto: address or an https: URL (push services refuse anything else).`,
  );
if (cfg.hooks !== undefined && typeof cfg.hooks !== "boolean")
  fail(`hooks must be true or false, not ${JSON.stringify(cfg.hooks)}.`);
const resourcesFlag = given(flags.resources);
if (resourcesFlag !== undefined && !dryRun)
  fail("--resources is for dry runs: a deploy uses the Workers' own resources.ts.");
const prod: Record<Role, WorkerResources> = {
  ...productionResources(),
  ...(resourcesFlag !== undefined
    ? (JSON.parse(readFileSync(resourcesFlag, "utf8")) as Partial<
        Record<Role, WorkerResources>
      >)
    : {}),
};
const varsWrong = varsRefusal(
  cfg.vars,
  new Set(Object.values(prod).flatMap((r) => r.secrets)),
);
if (varsWrong !== undefined) fail(varsWrong);
const rotate = new Set(flags.rotate);
if (rotate.has("VAPID_KEYS"))
  say(
    "  --rotate VAPID_KEYS: every device subscribed to push stops getting notifications until its owner turns them on again (Settings › Notifications).",
  );
const host: string = cfg.host;
const origin = `https://${host}`;
const rn = renamer(cfg.prefix);
say(
  `  ${origin}, resources named ${cfg.prefix}-*, images ${cfg.images.from === "prebuilt" ? `from ${cfg.images.source}` : "built with Docker"}`,
);

// ---- 2. Account ----

step("Cloudflare account");
const givenAccount = cfg.accountId;
const givenAccountOpt =
  givenAccount !== undefined && givenAccount !== ""
    ? { accountId: givenAccount }
    : {};
if (dryRun) mkdirSync(join(flags.state, ".."), { recursive: true });
const dry = dryRun
  ? await dryCf({
      stateFile: flags.state,
      ...givenAccountOpt,
      check: !quickDryRun,
    })
  : undefined;
const cf = dry ?? realCf(givenAccountOpt);
// The dry run's DNS is its pretend account's, so it never depends on the network.
const lookup = dry !== undefined ? dryLookup(dry.state) : dnsLookup();
const who = await cf.run(["auth", "whoami", "--json"]);
const whoami =
  who.code === 0
    ? jsonOf<{
        authenticated?: boolean;
        accounts?: { id: string; name: string }[];
      }>(who, "cf auth whoami")
    : {};
if (whoami.authenticated !== true)
  fail(
    "cf isn't signed in. Run `pnpm exec cf auth login` (or set CLOUDFLARE_API_TOKEN), then rerun.",
  );
const accounts = whoami.accounts ?? [];
if (
  cfg.accountId !== undefined &&
  cfg.accountId !== "" &&
  !accounts.some((a) => a.id === cfg.accountId)
)
  fail(
    `account ${cfg.accountId} (githost.config.jsonc) isn't one this login can use.`,
  );
if (cfg.accountId === undefined || cfg.accountId === "") {
  const [only] = accounts;
  if (only !== undefined && accounts.length === 1) cfg.accountId = only.id;
  else if (accounts.length === 0)
    fail("this login has no Cloudflare accounts.");
  else {
    if (!interactive())
      fail(
        `this login has ${accounts.length} accounts: pass --account <id> (${accounts.map((a) => `${a.id} ${a.name}`).join("; ")}).`,
      );
    accounts.forEach((a, i) => say(`  ${i + 1}. ${a.name} (${a.id})`));
    const pick = Number(await ask("Which account?"));
    const picked = accounts[pick - 1];
    if (picked === undefined) fail("no such account.");
    cfg.accountId = picked.id;
  }
}
cf.setAccount(cfg.accountId);
const accountName = accounts.find((a) => a.id === cfg.accountId)?.name ?? "";
say(`  ${accountName} (${cfg.accountId})`);
// A dry run's account is pretend: it never saves one, so the real run that follows asks the real login.
if (saveConfig(flags.config, dryRun ? withAccount(cfg, givenAccount) : cfg)) {
  const shown = relative(process.cwd(), flags.config);
  say(`  saved ${shown !== "" ? shown : flags.config}`);
}

/** `c` with `accountId` as given: left off when none was given. */
function withAccount(c: Config, accountId: string | undefined): Config {
  if (accountId !== undefined) return { ...c, accountId };
  const { accountId: _, ...rest } = c;
  return rest;
}

// Stops the dry run's stand-ins and removes the secrets file whatever happens next.
const cleanup: { (): unknown; sync?: boolean }[] = [];
if (dry !== undefined) cleanup.push(dry.close);
const finish = async () => {
  for (const f of cleanup.reverse()) await f();
};
process.on("exit", () => {
  for (const f of cleanup) if (f.sync === true) f();
});

try {
  const prov = provisionOf(prod);
  const roles = WORKERS.map((w) => w.role);
  const nameOf = (role: Role) => rn(`githost-${role}`);
  const dirOf = (role: Role) => join(root, workerSpec(role).dir);
  const created: string[] = [];
  const failed = (args: string[], r: CfResult): never =>
    fail(`cf ${args.join(" ")} failed:\n${said(r)}`);
  // Reads this run will make, started together: each `cf` takes about a second, mostly its own
  // start. A prefetched answer stands until the run's first write, after which every read is live.
  const ahead = new Map<string, Promise<CfResult>>();
  const WRITES = new Set([
    "create",
    "edit",
    "replace",
    "put",
    "delete",
    "update",
    "apply",
  ]);
  const prefetch = (args: string[]) => {
    if (!ahead.has(args.join("\0"))) ahead.set(args.join("\0"), cf.run(args));
  };
  const run = (args: string[], opts?: RunOptions): Promise<CfResult> => {
    if (args.some((a) => WRITES.has(a)) || args[0] === "deploy") ahead.clear();
    return (
      (opts === undefined ? ahead.get(args.join("\0")) : undefined) ??
      cf.run(args, opts)
    );
  };
  const must = async (args: string[], opts?: RunOptions) => {
    const r = await run(args, opts);
    if (r.code !== 0) failed(args, r);
    return r;
  };
  /** A command's JSON result; any failure stops the command. */
  const mustJson = async <T>(args: string[]): Promise<T> =>
    jsonOf<T>(await must(args), `cf ${args.join(" ")}`);
  /** Its JSON result, or undefined when what it asks about doesn't exist; any other failure stops. */
  const found = async <T>(args: string[]): Promise<T | undefined> => {
    const r = await run(args);
    if (r.code === 0) return jsonOf<T>(r, `cf ${args.join(" ")}`);
    if (isNotFound(r)) return undefined;
    return failed(args, r);
  };
  /** A D1 database by name (`cf` takes ids; names are the instance's). */
  const d1ByName = async (
    name: string,
  ): Promise<{ uuid: string; name: string } | undefined> =>
    (await mustJson<{ uuid: string; name: string }[]>(d1ListArgs(name))).find(
      (d) => d.name === name,
    );

  // ---- 2b. Version: what runs now, and whether this checkout may go over it ----

  step("Version");
  const git = gitIn(root);
  const target = currentVersion(git);
  if (target === undefined)
    fail(
      "this isn't a git checkout of githost: the version it deploys comes from git.",
    );
  if (!prov.r2.includes(RECORD_BUCKET))
    fail(
      `no Worker declares the R2 bucket ${RECORD_BUCKET}: the deploy record lives in it.`,
    );
  const bucket = rn(RECORD_BUCKET);
  const recordPath = `${bucket}/${RECORD_KEY}`;
  const recordArgs = [
    "r2",
    "objects",
    "get",
    RECORD_KEY,
    "--bucket-name",
    bucket,
    "--text",
  ];
  const secretsArgs = (worker: string) => [
    "workers",
    "secrets",
    "list",
    "--worker",
    worker,
  ];
  const d1ListArgs = (name: string) => ["d1", "list", "--name", name];
  const pageArgs = (cmd: string[], page: number) => [
    ...cmd,
    "--page",
    String(page),
    "--per-page",
    "100",
  ];
  const QUEUES_LIST = ["queues", "list"];
  const KV_LIST = ["kv", "namespaces", "list"];
  for (const args of [
    ["r2", "buckets", "list"],
    recordArgs,
    ...roles.map((r) => secretsArgs(nameOf(r))),
    ...prov.d1.map((d) => d1ListArgs(rn(d.name))),
    ...prov.r2.flatMap((b) => [
      ["r2", "buckets", "get", rn(b)],
      ["r2", "buckets", "lifecycle", "get", rn(b)],
    ]),
    pageArgs(QUEUES_LIST, 1),
    pageArgs(KV_LIST, 1),
  ])
    prefetch(args);
  // Read-only, and first: without R2 every R2 call fails, the record's read below included (2c says so).
  const r2List = await run(["r2", "buckets", "list"]);
  const r2Enabled = !isR2NotEnabled(r2List);
  let deployed: DeployedRecord | null = null;
  const deployedFlag = given(flags.deployed);
  if (deployedFlag !== undefined) {
    const c = git(
      "rev-parse",
      "--verify",
      "--quiet",
      `${deployedFlag}^{commit}`,
    );
    if (c === null)
      fail(
        `--deployed ${deployedFlag}: not a tag or commit in this checkout (\`git fetch --tags\`).`,
      );
    deployed = { version: deployedFlag, commit: c };
  } else if (r2Enabled) {
    // (Without R2 there is no bucket, so no record either.)
    const r = await run(recordArgs);
    if (r.code === 0) {
      try {
        deployed = JSON.parse(r.stdout) as DeployedRecord;
      } catch {
        fail(
          `${recordPath} isn't the record \`pnpm selfhost\` writes:\n${r.stdout.slice(0, 200)}`,
        );
      }
    } else if (!isNotFound(r))
      fail(`cf r2 objects get ${recordPath} failed:\n${said(r)}`);
  }
  /** Each Worker's secrets' names, or undefined for a Worker that doesn't exist yet. */
  const before = new Map<Role, Set<string> | undefined>();
  for (const role of roles) {
    const list = await found<{ name: string }[]>(secretsArgs(nameOf(role)));
    before.set(
      role,
      list === undefined ? undefined : new Set(list.map((x) => x.name)),
    );
  }
  const has = (role: Role, secret: string) =>
    before.get(role)?.has(secret) === true;
  const instanceExists =
    deployed !== null || [...before.values()].some((s) => s !== undefined);
  // Tests name their own stops (a dry run only), since this repository's tags are what they are.
  const stopsEnv = given(process.env.GITHOST_SELFHOST_STOPS);
  const stops: (string | Stop)[] =
    dryRun && stopsEnv !== undefined
      ? stopsEnv.split(",") /* "<stop>" or "<stop>:<contract>" */
      : REQUIRED_STOPS;
  const verdict = checkStops({
    deployed,
    target,
    exists: instanceExists,
    stops,
    git,
  });
  for (const n of verdict.notes ?? []) say(`  ${n}`);
  if (!verdict.ok) fail(verdict.message);
  // Accounts that hold a login this release reserves: one D1 query on the accounts database.
  const accountsDb = prov.d1.find((d) => d.binding === ACCOUNTS_DB);
  const accountsDbId =
    instanceExists && accountsDb !== undefined
      ? (await d1ByName(rn(accountsDb.name)))?.uuid
      : undefined;
  if (accountsDb !== undefined && accountsDbId !== undefined) {
    const args = ["d1", "query", accountsDbId, "--sql", reservedQuery()];
    const q = await run(args);
    if (q.code === 0) {
      const refusal = reservedRefusal(reservedTaken(rowsOf(q.stdout)));
      if (refusal !== undefined && flags["accept-reserved"] !== true)
        fail(refusal);
      if (refusal !== undefined)
        say(`  ⚠ --accept-reserved: ${refusal.split("\n")[0]}`);
      // No accounts table yet holds no logins.
    } else if (!isNotFound(q) && !/no such table: accounts\b/.test(said(q)))
      fail(
        `cf d1 query ${rn(accountsDb.name)} (accounts holding reserved logins) failed:\n${said(q)}`,
      );
  }
  const short = (v: string) => (/^[0-9a-f]{40}$/.test(v) ? v.slice(0, 12) : v);
  say(
    `  ${short(target.version)}${!instanceExists ? " (a new instance)" : deployed !== null ? ` over ${short(deployed.version)}` : " over a version nothing recorded"}`,
  );

  // ---- 2c. Preflight: what would stop the run partway, or shouldn't deploy, said before anything is built ----

  step("Preflight");
  // Every public Worker's hostname: the instance's own, and those under it (api.<host>).
  const hosts = WORKERS.flatMap((w) =>
    w.host !== undefined ? [hostOf(w.host, host)] : [],
  );
  const findings = [
    ...checkCheckout(git, { dryRun }),
    checkR2(r2List, `${accountName} (${cfg.accountId})`),
  ];
  for (const h of hosts)
    findings.push(
      ...(await checkHostname(h, lookup, { first: !instanceExists })),
    );
  for (const l of findingLines(findings)) say(`  ${l}`);
  const refusals = findings.filter((f) => f.level === "refuse");
  if (refusals.length > 0)
    fail(
      `${refusals.map((f) => f.message).join("\n\n✗ ")}\n\nNothing was built or created.`,
    );

  // ---- 3. Build ----

  if (!flags["no-build"]) {
    step("Building wire.wasm and the MCP views (the Workers bundle both)");
    const { buildWasm, buildViews, lock, all } = await import("./build.ts");
    const unlock = await lock();
    try {
      await all([buildWasm(), buildViews()]);
    } finally {
      unlock();
    }
  }

  // ---- 4. Resources ----

  step("D1 databases");
  const ids: Record<string, string> = {};
  for (const d of prov.d1) {
    const name = rn(d.name);
    let id = (await d1ByName(name))?.uuid;
    if (id === undefined) {
      id = (await mustJson<{ uuid: string }>(["d1", "create", "--name", name]))
        .uuid;
      created.push(`D1 ${name}`);
    }
    ids[name] = id;
    // Read replication spreads reads over regions (docs/selfhost/deploy.md). Without it every
    // read goes to the primary, which is correct, so a failure only warns.
    const info = await mustJson<{ read_replication?: { mode?: string } }>([
      "d1",
      "get",
      id,
    ]);
    let repl = info.read_replication?.mode ?? "disabled";
    if (repl !== "auto") {
      const args = ["d1", "edit", id, "--read-replication-mode", "auto"];
      const r = await run(args);
      if (r.code === 0) {
        created.push(`D1 ${name} read replication`);
        repl = "auto";
      } else
        say(
          `  ⚠ ${name}: couldn't turn on read replication (${said(r).split("\n")[0] ?? ""}); reads all go to the primary. The database's Settings in the dashboard can turn it on.`,
        );
    }
    say(`  ${name} ${id} (read replication ${repl}, ${d.role}'s)`);
  }
  if (prov.d1.length === 0) say("  none in this release");

  step("R2");
  for (const b of prov.r2) {
    const name = rn(b);
    const info = await found<{ name: string }>(["r2", "buckets", "get", name]);
    if (info === undefined) {
      await must(["r2", "buckets", "create", "--name", name]);
      created.push(`R2 bucket ${name}`);
    }
    say(`  bucket ${name}`);
    // The bucket's rules are one document: read it, add or fix githost's own, keep the rest.
    const { rules = [] } = await mustJson<{ rules?: LifecycleRule[] }>([
      "r2",
      "buckets",
      "lifecycle",
      "get",
      name,
    ]);
    const own = LIFECYCLE[b] ?? [];
    const want: LifecycleRule[] = own.map((r) => ({
      id: r.name,
      enabled: true,
      conditions: { prefix: r.prefix },
      deleteObjectsTransition: {
        condition: { type: "Age", maxAge: r.days * 86400 },
      },
    }));
    // R2's default rule aborts incomplete multipart uploads after 7 days; artifacts and caches
    // upload in parts and depend on it (docs/using/ci.md, "Caches"). Put one back if it's gone.
    if (!rules.some((r) => r.abortMultipartUploadsTransition !== undefined))
      want.push({
        id: "abort-multipart",
        enabled: true,
        conditions: { prefix: "" },
        abortMultipartUploadsTransition: {
          condition: { type: "Age", maxAge: 7 * 86400 },
        },
      });
    const same = (a: LifecycleRule, b: LifecycleRule) =>
      JSON.stringify(a) === JSON.stringify(b);
    const next = [
      ...rules.filter((r) => !want.some((w) => w.id === r.id)),
      ...want.map((w) => rules.find((r) => r.id === w.id && same(r, w)) ?? w),
    ];
    const changed = want.filter(
      (w) => !rules.some((r) => r.id === w.id && same(r, w)),
    );
    if (changed.length > 0) {
      await must([
        "r2",
        "buckets",
        "lifecycle",
        "replace",
        name,
        "--rules",
        JSON.stringify(next),
        "--force",
      ]);
      for (const w of changed) created.push(`R2 lifecycle ${name} ${w.id}`);
    }
    for (const r of own)
      say(
        `    lifecycle ${r.name}: ${r.prefix} after ${r.days} day${r.days > 1 ? "s" : ""}`,
      );
    say("    lifecycle: incomplete multipart uploads aborted after 7 days");
  }

  /** Every item a paged list holds, by name, with its id. */
  const listAll = async <T>(
    cmd: string[],
    key: (x: T) => [string, string],
  ): Promise<Map<string, string>> => {
    const all = new Map<string, string>();
    for (let page = 1; ; page++) {
      const batch = await mustJson<T[]>(pageArgs(cmd, page));
      for (const x of batch) all.set(...key(x));
      if (batch.length < 100) return all;
    }
  };

  step("KV namespaces");
  const haveKv = await listAll<{ id: string; title: string }>(KV_LIST, (n) => [
    n.title,
    n.id,
  ]);
  for (const k of prov.kv) {
    const name = rn(k);
    let id = haveKv.get(name);
    if (id === undefined) {
      id = (
        await mustJson<{ id: string }>([
          "kv",
          "namespaces",
          "create",
          "--title",
          name,
        ])
      ).id;
      haveKv.set(name, id);
      created.push(`KV ${name}`);
    }
    ids[name] = id;
    say(`  ${name} ${id}`);
  }
  if (prov.kv.length === 0) say("  none in this release");

  step("Queues");
  const haveQueues = await listAll<{ queue_id: string; queue_name: string }>(
    QUEUES_LIST,
    (q) => [q.queue_name, q.queue_id],
  );
  for (const q of prov.queues) {
    const name = rn(q);
    if (!haveQueues.has(name)) {
      const made = await mustJson<{ queue_id: string }>([
        "queues",
        "create",
        "--queue-name",
        name,
      ]);
      haveQueues.set(name, made.queue_id);
      created.push(`queue ${name}`);
    }
  }
  say(
    `  ${prov.queues.length > 0 ? prov.queues.map(rn).join(", ") : "none in this release"}`,
  );

  // ---- 5. Images ----

  step("Container images");
  const images: Record<string, string> = {};
  if (prov.images.length === 0) say("  none in this release");
  else if (cfg.images.from === "prebuilt") {
    // Push and pull, for as long as a run takes.
    const creds = await mustJson<{ username?: string; password: string }>([
      "containers",
      "registries",
      "credentials",
      "generate",
      CF_REGISTRY,
      "--expiration-minutes",
      "60",
      "--permissions",
      "push",
      "--permissions",
      "pull",
    ]);
    let src: Registry | undefined,
      dst: Registry | undefined,
      dstBase = `https://${CF_REGISTRY}`;
    let sourceBase = `https://${cfg.images.source.split("/")[0]}`;
    const sourcePath = cfg.images.source.split("/").slice(1).join("/");
    // A private package (GHCR): a token with read:packages, for the registry's token endpoint only.
    // Never written anywhere; the username is the package's owner unless GITHOST_GHCR_USER says otherwise.
    const ghcrToken = given(process.env.GITHOST_GHCR_TOKEN);
    const sourceAuth =
      ghcrToken !== undefined
        ? {
            token: `${given(process.env.GITHOST_GHCR_USER) ?? sourcePath.split("/")[0]}:${ghcrToken}`,
          }
        : undefined;
    if (ghcrToken !== undefined)
      say(`  pulling from ${cfg.images.source} with GITHOST_GHCR_TOKEN`);
    if (dryRun) {
      // Stand-ins for the source registry (GHCR) and the account's registry.
      src = await startRegistry({
        auth: "bearer",
        ...(sourceAuth !== undefined ? { tokenBasic: sourceAuth.token } : {}),
      });
      dst = await startRegistry({
        auth: { basic: `${creds.username ?? "v1"}:${creds.password}` },
      });
      cleanup.push(src.close, dst.close);
      sourceBase = src.base;
      dstBase = dst.base;
    }
    const from = registry(
      sourceBase,
      sourceAuth !== undefined ? { auth: sourceAuth } : {},
    );
    const to = registry(dstBase, {
      auth: { basic: `${creds.username ?? "v1"}:${creds.password}` },
    });
    for (const img of prov.images) {
      // The Dockerfile's path is its Worker's: relative to that Worker's package.
      const dockerfile = relative(root, join(dirOf(img.role), img.dockerfile));
      const tag = imageTag(dockerfile);
      const dirty = dirtyInputs(dockerfile);
      if (dirty.length > 0)
        say(
          `  ⚠ ${img.key}: uncommitted changes to its inputs (${dirty.length}); the prebuilt image is built from what's committed. Use --images docker to deploy your changes.`,
        );
      const srcRepo = `${sourcePath}/githost-${img.key}`;
      if (dryRun) src!.seed(srcRepo, tag, `${img.key} ${tag}`);
      const dstRepo = `${cfg.accountId}/${rn(`githost-${img.key}`)}`;
      let digest: string;
      try {
        digest = await copyImage({
          from: {
            client: from,
            repo: srcRepo,
            ref: tag,
            name: `${cfg.images.source}/githost-${img.key}`,
          },
          to: {
            client: to,
            repo: dstRepo,
            tag,
            name: `${CF_REGISTRY}/${dstRepo}`,
          },
          log: (s) => say(`    ${s}`),
        });
      } catch (e) {
        if (/^no image /.test((e as Error).message))
          fail(
            `${(e as Error).message}. CI hasn't published the ${img.key} image for this checkout yet (.github/workflows/images.yml builds it on every push to main that changes it), or the package is private and ${ghcrToken !== undefined ? "GITHOST_GHCR_TOKEN's user can't see it" : "needs GITHOST_GHCR_TOKEN"} (GitHub can answer "not found" for both). Wait for the workflow, see docs/selfhost/index.md "Container images", or build it yourself with --images docker (needs Docker).`,
          );
        throw e;
      }
      images[`${img.className}/${img.key}`] =
        `${CF_REGISTRY}/${dstRepo}@${digest}`;
      say(
        `  ${img.key} ${tag} -> ${CF_REGISTRY}/${dstRepo}@${digest.slice(0, 19)}…`,
      );
    }
  } else
    say(
      "  built by cf deploy from the Dockerfiles (needs Docker running, for --dry-run too)",
    );

  // ---- 6. Each Worker's secrets, the vars derived from them, and the instance ----

  step("Secrets");
  // Every value made or given here is kept in the secrets folder (scripts/selfhost/secrets.ts)
  // before the deploy that uploads it: Cloudflare never hands one back.
  const secretsDir =
    given(flags["secrets-dir"]) ??
    (dryRun ? `${flags.state}.secrets` : defaultSecretsDir(cfg.host));
  if (!dryRun && inside(secretsDir, root))
    fail(
      `--secrets-dir ${secretsDir} is inside the checkout: secrets are kept outside it, so no commit or copy of the checkout carries them.`,
    );
  const kept = loadSecrets(secretsDir);
  const keptOf = (role: Role, s: string): string | undefined => kept[role]?.[s];
  /** What this run gives each Worker, by role. */
  const put: Record<string, Record<string, string>> = {};
  const give = (role: Role, s: string, v: string) => {
    (put[role] ??= {})[s] = v;
  };
  const holders = (s: string) =>
    roles.filter((r) => prod[r].secrets.includes(s));
  const declaring = [...new Set(roles.flatMap((r) => prod[r].secrets))];
  let claim: string | undefined;
  let acceptanceToken: string | undefined;
  const lost: string[] = [];
  for (const s of declaring) {
    const kind = KINDS[s];
    const hs = holders(s);
    if (kind !== undefined && kind.perWorker === true) {
      // Each Worker its own: a new one where it has none, the next kid prepended on --rotate.
      for (const role of hs) {
        const old = keptOf(role, s);
        if (rotate.has(s)) {
          if (old === undefined)
            fail(
              `--rotate ${s}: the secrets folder has no ${s} for ${nameOf(role)}, so the old keys can't stay in its ring. Restore the folder first.`,
            );
          give(
            role,
            s,
            kind.ring === true ? rotateRing(kind, old) : makeSecret(kind),
          );
        } else if (!has(role, s)) give(role, s, old ?? makeSecret(kind));
      }
    } else if (kind !== undefined) {
      // One value for the instance, the same in every Worker that declares it.
      const old = hs.map((r) => keptOf(r, s)).find((v) => v !== undefined);
      const missing = hs.filter((r) => !has(r, s));
      let value: string | undefined;
      if (rotate.has(s)) {
        if (old === undefined && kind.ring === true)
          fail(
            `--rotate ${s}: the secrets folder doesn't have it, so the old keys can't stay in its ring. Restore the folder first.`,
          );
        value =
          kind.ring === true && old !== undefined
            ? rotateRing(kind, old)
            : makeSecret(kind);
        for (const r of hs) give(r, s, value);
      } else if (missing.length > 0) {
        if (old === undefined && missing.length < hs.length)
          fail(
            `${s} is on ${hs
              .filter((r) => has(r, s))
              .map(nameOf)
              .join(
                ", ",
              )} but not in the secrets folder, so ${missing.map(nameOf).join(", ")} can't be given the same value. Restore the folder, or rotate it where that's safe.`,
          );
        value = old ?? makeSecret(kind);
        for (const r of missing) give(r, s, value);
      }
    } else if (s === "ADMIN_CLAIM") {
      for (const role of hs)
        if (!has(role, s) || flags["new-claim"] || rotate.has(s)) {
          claim ??= randomBytes(24).toString("base64url");
          give(role, s, claim);
        }
    } else if (s === "ACCEPTANCE_TOKEN") {
      if (!cfg.acceptance) {
        for (const role of hs)
          if (has(role, s))
            say(
              `  ⚠ ACCEPTANCE_TOKEN is set but acceptance is off: remove it with \`pnpm exec cf workers secrets delete ACCEPTANCE_TOKEN --worker ${nameOf(role)}\`.`,
            );
        continue;
      }
      for (const role of hs)
        if (!has(role, s) || rotate.has(s)) {
          acceptanceToken ??= randomBytes(32).toString("hex");
          give(role, s, acceptanceToken);
        }
    } else {
      // The operator's: a provider's client secret when its sign-in is configured, Stripe's when given.
      const provider = PROVIDERS.find((p) => p.secret === s);
      if (provider !== undefined && !provider.configured(cfg.signin)) continue;
      for (const role of hs) {
        if (has(role, s)) continue;
        const v =
          given(process.env[`GITHOST_${s}`]) ??
          hs.map((r) => keptOf(r, s)).find((x) => x !== undefined);
        if (v !== undefined) give(role, s, v);
        else if (provider === undefined) continue;
        else if (dryRun) give(role, s, "dry-run-client-secret");
        else if (interactive())
          give(
            role,
            s,
            await askHidden(
              `${s} (the client secret from ${provider.id}'s app registration):`,
            ),
          );
        else
          fail(
            `${provider.id} sign-in is configured but ${s} isn't set: pass it as the environment variable GITHOST_${s}.`,
          );
      }
    }
  }
  for (const s of OPTIONAL_GIVEN)
    if (
      given(process.env[`GITHOST_${s}`]) !== undefined &&
      holders(s).length === 0
    )
      say(`  ⚠ GITHOST_${s} is set, but no Worker in this release reads ${s}.`);
  /** The value a Worker will hold: this run's, or the folder's. */
  const valueOf = (role: Role, s: string): string | undefined =>
    put[role]?.[s] ?? keptOf(role, s);
  for (const role of roles) {
    const given = Object.keys(put[role] ?? {});
    const keeping = [...(before.get(role) ?? [])].filter(
      (k) => !given.includes(k),
    );
    if (given.length + keeping.length === 0) continue;
    say(
      `  ${nameOf(role)}: ${given.length > 0 ? `setting ${given.join(", ")}` : "nothing new"}${keeping.length > 0 ? `; keeping ${keeping.join(", ")}` : ""}`,
    );
    for (const k of keeping)
      if (KINDS[k] !== undefined && keptOf(role, k) === undefined)
        lost.push(`${k} (${nameOf(role)})`);
  }
  for (const k of rotate) say(`  rotating ${k}`);
  if (lost.length > 0)
    say(
      `  ⚠ not in the secrets folder (set before it kept them): ${lost.join(", ")}. Cloudflare can't hand them back; \`--rotate\` replaces one where that's safe.`,
    );
  keepSecrets(secretsDir, cfg.host, put);
  say(`  kept in ${dryRun ? relative(root, secretsDir) : secretsDir}`);
  // This run's uploads reach cf in files only this user can read, removed as soon as the deploys end.
  const uploadDir = mkdtempSync(join(tmpdir(), "githost-selfhost-"));
  const rmUpload = () => rmSync(uploadDir, { recursive: true, force: true });
  rmUpload.sync = true;
  cleanup.push(rmUpload);
  const secretsFiles = new Map<Role, string>();
  for (const role of roles) {
    const values = put[role];
    if (values === undefined) continue;
    const f = join(uploadDir, `${role}.json`);
    writeFileSync(f, JSON.stringify(values), { mode: 0o600 });
    chmodSync(f, 0o600);
    secretsFiles.set(role, f);
  }

  step("Instance");
  // The public halves of the keys, as vars, for the Workers that verify with them. Derived from
  // the folder, so a Worker holding keys the folder lacks can't have its public keys published.
  const derived: Record<string, string> = { PUBLIC_ORIGIN: origin };
  if (pushSubject !== "") derived.VAPID_SUBJECT = pushSubject;
  const needs = (v: string) => roles.some((r) => v in prod[r].vars);
  const ringOf = (role: Role, s: string): string => {
    const v = valueOf(role, s);
    if (v === undefined)
      fail(
        `${nameOf(role)} has ${s}, but the secrets folder (${secretsDir}) doesn't: its public keys can't be derived. Restore the folder.`,
      );
    return v;
  };
  if (needs("PRINCIPAL_PUBLIC_KEYS")) {
    const [holder] = holders("PRINCIPAL_KEYS");
    if (holder !== undefined)
      derived.PRINCIPAL_PUBLIC_KEYS = JSON.stringify(
        publicKeys(ringOf(holder, "PRINCIPAL_KEYS")),
      );
  }
  if (needs("SERVICE_PUBLIC_KEYS"))
    derived.SERVICE_PUBLIC_KEYS = JSON.stringify(
      Object.fromEntries(
        holders("SERVICE_KEYS").map((r) => [
          r,
          publicKeys(ringOf(r, "SERVICE_KEYS")),
        ]),
      ),
    );
  if (needs("VAPID_PUBLIC_KEY")) {
    const [holder] = holders("VAPID_KEYS");
    if (holder !== undefined)
      derived.VAPID_PUBLIC_KEY = (
        JSON.parse(ringOf(holder, "VAPID_KEYS")) as { publicKey: string }
      ).publicKey;
  }
  const { workers, undeclared } = resolveWorkers(prod, {
    prefix: cfg.prefix,
    host: cfg.host,
    ids,
    images,
    // A Worker declares exactly what it will have: what it has, and what this run gives it. cf
    // refuses a declared secret the Worker neither has nor is given, and keeps every one it isn't.
    secrets: Object.fromEntries(
      roles.map((r) => [
        r,
        [...(before.get(r) ?? []), ...Object.keys(put[r] ?? {})],
      ]),
    ),
    vars: { ...cfg.vars, ...signinVars(cfg.signin), ...derived },
    rateLimitNamespaces: Object.fromEntries(
      Object.entries(cfg.rateLimitNamespaces ?? {}).map(([k, v]) => [
        k,
        String(v),
      ]),
    ),
  });
  for (const v of undeclared)
    say(`  ⚠ ${v}: no Worker in this release reads it, so it isn't set.`);
  const instanceDir = join(
    root,
    ".cloudflare",
    dryRun ? "selfhost-dry-run" : "selfhost",
  );
  mkdirSync(instanceDir, { recursive: true });
  const instance: Instance = {
    host: cfg.host,
    ...(cfg.hooks === false ? { hooks: false } : {}),
    workers,
  };
  const instanceFile = join(instanceDir, "instance.json");
  writeFileSync(instanceFile, JSON.stringify(instance, null, 2) + "\n");
  say(`  ${relative(root, instanceFile)}`);

  // ---- 7. Build, order, migrate, deploy ----

  /** Each Worker's deployed name -> the Workers it binds, by role. */
  const edges = new Map<Role, Role[]>();
  const byName = new Map(roles.map((r) => [workers[r].name, r]));
  if (quickDryRun) {
    // No builds: the edges config/workers.ts gives each Worker in production, which its build binds.
    say("\n  Workers: not built (GITHOST_SELFHOST_DEPLOY_CHECK=skip)");
    for (const w of WORKERS)
      edges.set(w.role, [
        ...new Set(edgesIn(w, "production").map((e) => e.to)),
      ]);
  } else {
    step(`Building ${roles.length} Workers for the instance`);
    // Three at a time: each is a full bundle, and nine at once only contend for the machine.
    const built: { role: Role; r: CfResult }[] = [];
    const queue = [...roles];
    await Promise.all(
      [1, 2, 3].map(async () => {
        for (let role = queue.shift(); role !== undefined; role = queue.shift())
          built.push({
            role,
            r: await cf.run(["build", "--mode", "production"], {
              cwd: dirOf(role),
              env: { [INSTANCE_ENV]: instanceFile },
            }),
          });
      }),
    );
    built.sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role));
    for (const { role, r } of built) {
      if (r.code !== 0)
        fail(`cf build (${workerSpec(role).dir}) failed:\n${said(r)}`);
      const b = builtEdges(dirOf(role));
      if (b.name !== workers[role].name)
        fail(
          `${join(workerSpec(role).dir, BUILT)} names ${b.name !== "" ? b.name : "no Worker"}, not ${workers[role].name}: its cloudflare.config.ts didn't read the instance (${INSTANCE_ENV}).`,
        );
      const to: Role[] = [];
      for (const n of b.binds) {
        const t = byName.get(n);
        if (t === undefined)
          fail(
            `${workers[role].name} binds ${n}, which this instance doesn't deploy.`,
          );
        to.push(t);
      }
      edges.set(role, to);
      say(
        `  ${workers[role].name}${to.length > 0 ? ` binds ${to.map((t) => workers[t].name).join(", ")}` : ""}`,
      );
    }
  }
  let order: Role[];
  try {
    order = deployOrder(edges);
  } catch (e) {
    fail(`${(e as Error).message}. Nothing was deployed.`);
  }

  step("D1 migrations");
  for (const d of prov.d1) {
    const name = rn(d.name);
    // Relative to the declaring Worker's package (absolute in tests).
    const dir = resolve(dirOf(d.role), d.migrationsDir);
    if (!existsSync(dir)) {
      say(`  ${name}: none (${relative(root, dir)} doesn't exist)`);
      continue;
    }
    const r = await must([
      "d1",
      "migrations",
      "apply",
      ids[name] ?? "",
      "--dir",
      dir,
    ]);
    const last = said(r).trim().split("\n").at(-1) ?? "";
    say(`  ${name}: ${last !== "" ? last : "up to date"}`);
  }
  if (prov.d1.length === 0) say("  none in this release");

  step(
    dryRun ? "Deploy (cf deploy --dry-run: checked, not uploaded)" : "Deploy",
  );
  say(
    `  in the order their bindings need: ${order.map((r) => workers[r].name).join(" → ")}`,
  );
  for (const role of order) {
    const w = workers[role];
    say(`  cf deploy ${w.name}${w.host !== undefined ? ` (${w.host})` : ""}`);
    const r = await cf.deploy({
      dir: dirOf(role),
      worker: w.name,
      instance: instanceFile,
      prebuilt: !quickDryRun,
      secretsFile: secretsFiles.get(role),
      domain: w.host,
    });
    if (r.code !== 0) fail(`cf deploy (${w.name}) failed:\n${said(r)}`);
  }
  rmUpload();

  // What the release no longer uses: listed every run until pruned (scripts/selfhost/prune.ts).
  const usedNow = usedBy(prov, rn);
  const candidates = unused(usedBefore(deployed), usedNow, deployed?.unused);
  const d1Unused: { name: string; uuid: string }[] = [];
  for (const n of candidates.d1) {
    const d = await d1ByName(n);
    if (d !== undefined) d1Unused.push(d);
  }
  let leftover: Names = {
    d1: d1Unused.map((d) => d.name),
    queues: candidates.queues.filter((q) => haveQueues.has(q)),
  };
  const named = [
    ...leftover.d1.map((n) => `${n} (D1)`),
    ...leftover.queues.map((n) => `${n} (queue)`),
  ];
  // What this instance runs, for the next run's checks: written as soon as the deploys succeed,
  // and again after a prune.
  const writeRecord = async () => {
    const recordDir = mkdtempSync(join(tmpdir(), "githost-selfhost-version-"));
    try {
      const f = join(recordDir, "deployed.json");
      writeFileSync(
        f,
        JSON.stringify({
          ...target,
          floor: floorFor({ deployed, target, stops, git }),
          at: new Date().toISOString(),
          resources: usedNow,
          unused: leftover,
        }) + "\n",
      );
      await must([
        "r2",
        "objects",
        "put",
        RECORD_KEY,
        "--bucket-name",
        bucket,
        "--file",
        f,
        "--content-type",
        "application/json",
      ]);
    } finally {
      rmSync(recordDir, { recursive: true, force: true });
    }
  };
  await writeRecord();

  // ---- 8. Done ----

  if (named.length > 0 && flags.prune) {
    step("Prune");
    say(`  deleting: ${named.join(", ")}`);
    if (!flags.yes) {
      if (!interactive()) fail("--prune deletes data: confirm with --yes.");
      if ((await ask("Delete them? Type yes:")).trim() !== "yes")
        fail("nothing deleted.");
    }
    for (const d of d1Unused) await must(["d1", "delete", d.uuid, "--force"]);
    for (const n of leftover.queues)
      await must(["queues", "delete", haveQueues.get(n) ?? "", "--force"]);
    say(`  deleted ${named.length}`);
    leftover = { d1: [], queues: [] };
    await writeRecord();
  }

  step(dryRun ? "Dry run complete" : "Done");
  if (created.length > 0) say(`  created: ${created.join(", ")}`);
  else say("  nothing new to create: every resource already existed");
  say(`\n  githost: ${origin}`);
  for (const h of hosts) if (h !== cfg.host) say(`           https://${h}`);
  let claimed = null;
  if (!dryRun) claimed = await signinStatus(origin);
  if (claim !== undefined) {
    say(
      `\n  Claim the first administrator account (one use; anyone with this link can claim it):`,
    );
    say(`  ${origin}/signin/claim?code=${claim}`);
  } else if (claimed?.claim === true)
    say(
      "\n  The instance is unclaimed, and its claim link was printed by an earlier run. `pnpm selfhost --new-claim` issues a new one.",
    );
  else if (claimed?.claim === false)
    say("\n  The first administrator has claimed this instance.");
  if (acceptanceToken !== undefined) {
    const api = workers[holders("ACCEPTANCE_TOKEN")[0] ?? roles[0]!];
    say(
      `\n  ACCEPTANCE_TOKEN (shown once; https://${api.host ?? cfg.host}/acceptance/* answers to it): ${acceptanceToken}`,
    );
  }
  const configured = PROVIDERS.filter((p) => p.configured(cfg.signin));
  say(`\n  Sign-in providers register these callback URLs:`);
  for (const p of PROVIDERS)
    say(
      `    ${p.id.padEnd(7)}${origin}/signin/${p.id}/callback${configured.includes(p) ? "" : "   (not configured)"}`,
    );
  say(`  Clone URLs look like ${origin}/<owner>/<repo>.git`);
  if (named.length > 0 && !flags.prune) {
    say(`\n  No longer used by this release: ${named.join(", ")}.`);
    if (leftover.d1.length > 0)
      say(
        // cf has no D1 export command yet; wrangler's needs no configuration, only the name.
        `  Back up what you want first (\`pnpm exec wrangler d1 export ${leftover.d1[0]} --remote --output ${leftover.d1[0]}.sql\`),`,
      );
    say("  then rerun with --prune to delete them.");
  } else if (flags.prune && named.length === 0)
    say("\n  --prune: nothing this release no longer uses.");
  if (dry !== undefined) {
    const count = (e: string) => dry.log.filter((l) => l.effect === e).length;
    say(
      `\n  Cloudflare stand-in: ${count("read")} reads, ${count("create")} creates, ${count("write")} writes, ${count("deploy")} deploys (dry-run). Pretend account: ${relative(root, flags.state)}`,
    );
    const logFile = given(process.env.GITHOST_SELFHOST_LOG);
    if (logFile !== undefined)
      writeFileSync(
        logFile,
        JSON.stringify(
          {
            log: dry.log,
            created,
            order: order.map((r) => workers[r].name),
            put: Object.fromEntries(
              Object.entries(put).map(([r, v]) => [
                nameOf(r as Role),
                Object.keys(v),
              ]),
            ),
          },
          null,
          2,
        ),
      );
  }
} finally {
  await finish();
}

/** GET /api/signin's `claim`: true while unclaimed with a claim code set. Null if it can't tell. */
async function signinStatus(
  origin: string,
): Promise<{ claim?: boolean } | null> {
  try {
    const r = await fetch(`${origin}/api/signin`);
    return r.ok ? ((await r.json()) as { claim?: boolean }) : null;
  } catch {
    return null;
  }
}
