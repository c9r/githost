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
//                 [--rate-limit-namespace N]  (the anonymous rate limiter's id, unique in the account)
//                 [--env prod|staging]  (which of the secrets folder's files: githost-auth.<env>.env, githost-gateway.<env>.env)
//                 [--auth-env prod|staging]  (whose githost-auth file the sign-in pairs come from; default --env's)
//                 [--sign-in google[,github,oidc]]  (only these providers, though the auth file has others)
//                 [--check | --no-check]  (after the deploy, the checks and their summary; on with --acceptance)
//                 [--secrets-dir DIR]  (where the instance's secret values are kept, outside the checkout;
//                                       default ~/.config/githost/secrets/<hostname>)
//
// Every step finds what exists before creating anything, so rerunning is safe, and rerunning after
// `git pull` is the upgrade. It talks to Cloudflare only through `cf` (scripts/selfhost/cf.ts).
// In order:
//   1. the instance's settings (githost.config.jsonc: asked for once, then read)
//   2. the Cloudflare account: cf's profile `githost` (CLOUDFLARE_AUTH_PROFILE names another),
//      signed in once with `cf auth create githost`; the account is the one holding the host's
//      zone, refused when the profile can't reach it; the profile is bound to this checkout
//      (`cf auth activate`), and the version the instance runs: refuses to go
//      past a required stop it hasn't run (scripts/selfhost/stops.ts), or over accounts whose
//      logins this release reserves (scripts/selfhost/reserved.ts); then the preflight, read-only
//      (scripts/selfhost/preflight.ts): refuses uncommitted changes to tracked files, an account
//      without R2, and a first deploy onto a hostname that already has a DNS record; warns off a
//      release tag, or when the hostname's zone isn't on Cloudflare's nameservers
//   3. build what the gateway bundles: wire.wasm and the MCP views
//   4. D1 databases, the R2 bucket and its lifecycle rules, queues (all read from
//      apps/gateway/resources.ts, so a resource added there is created next run)
//   5. container images: CI's prebuilt image for this checkout, copied into the account's registry
//      and pinned by digest; one that can't be read without a token is built by the deploy when
//      Docker is running (or every one, --images docker)
//   6. resolve the instance (scripts/selfhost/instance.ts: what both Workers' cloudflare.config.ts
//      read); generate the secrets that don't exist yet; build the web UI for it
//   7. apply D1 migrations, then `cf deploy` the gateway and the web UI (Durable Objects and
//      containers deploy with the gateway)
//   8. migrate: ask the deployed gateway to bring every store's schema up to date
//   9. record the version it deployed (in the instance's bucket), print the URL, the first-admin
//      claim link, and what to register with sign-in providers
//  10. with --acceptance, the checks (scripts/selfhost/check.ts): their summary holds no secrets
//
// --dry-run runs all of it with the real `cf` against a stand-in for Cloudflare's API on loopback
// (scripts/selfhost/dry-api.ts) and a local stand-in registry, and deploys with `cf deploy
// --dry-run`, which builds and checks each Worker: everything short of uploading. Its pretend
// account persists in .cloudflare/selfhost-dry-run.json, so a second dry run shows what a rerun
// would do (nothing new).
import { spawnSync } from "node:child_process";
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
import { join, relative } from "node:path";
import {
  resources as gatewayResources,
  type GatewayResources,
} from "../apps/gateway/resources.ts";
import { parseArgs } from "node:util";
import {
  DEFAULTS,
  ask,
  interactive,
  loadConfig,
  saveConfig,
  validHost,
  validPrefix,
  validPushSubject,
  type Config,
} from "./selfhost/config.ts";
import { vapidKeysSync } from "./vapid-keys.ts";
import { startRegistry } from "./selfhost/dry-registry.ts";
import {
  copyImage,
  dirtyInputs,
  imageTag,
  registry,
  root,
} from "./selfhost/images.ts";
import {
  GATEWAY,
  WEB,
  drainShards,
  renamer,
  resolveInstance,
  resourcesOf,
  varsRefusal,
} from "./selfhost/render.ts";
import type { Instance } from "./selfhost/instance.ts";
import type { LifecycleRule } from "./selfhost/dry-api.ts";
import { INSTANCE_ENV } from "./selfhost/instance.ts";
import {
  PROVIDER_KEYS,
  defaultSecretsDir,
  SECRETS_ENVS,
  envFileName,
  type SecretsEnv,
  inside,
  providerCredentials,
  readEnvFile,
  refreshReadme,
  writeEnvFile,
} from "./selfhost/secrets.ts";
import { startSyncStandIn } from "./selfhost/dry-sync.ts";
import { StillFilling, migrate } from "./selfhost/migrate.ts";
import { EPOCH_QUERY, epochRefusal, TABLES_QUERY } from "./selfhost/epoch.ts";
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
  authProfile,
  realCf,
  said,
  type CfResult,
  type Deploy,
  type RunOptions,
} from "./selfhost/cf.ts";

type Registry = Awaited<ReturnType<typeof startRegistry>>;

const CF_REGISTRY = "registry.cloudflare.com";

/** R2 lifecycle rules for the packs bucket (docs/selfhost/deploy.md, "Packs" and "CI logs"). */
const LIFECYCLE = [
  // Temporary fetch packs a failed response left behind.
  { name: "expire-fetch-tmp", prefix: "tmp/", days: 1 },
  // Live CI log parts, which nothing deletes by request (whole logs stay).
  { name: "expire-ci-live", prefix: "ci/live/", days: 7 },
];

/** Secrets the command makes itself. Each is generated only when the Worker doesn't have it yet. */
const GENERATED: Record<string, () => string> = {
  INTERNAL_SECRET: () => randomBytes(32).toString("hex"),
  AUTH_SECRET: () => randomBytes(32).toString("base64"),
  JOB_TOKEN_KEYS: () =>
    JSON.stringify([{ kid: "k1", key: randomBytes(32).toString("base64") }]),
  // Web Push's key pair (docs/selfhost/push.md): made once, kept forever; a new one unsubscribes every device.
  VAPID_KEYS: () => JSON.stringify(vapidKeysSync()),
};

/** What --rotate can replace: the generated secrets, the claim and the acceptance token. */
const ROTATABLE = [
  ...Object.keys(GENERATED),
  "ADMIN_CLAIM",
  "ACCEPTANCE_TOKEN",
];

/**
 * Sign-in providers: their credentials' names in the secrets folder's auth file, and the names the
 * gateway reads them by (AUTH_GITHUB_CLIENT_ID…), both secrets.
 */
const PROVIDERS = PROVIDER_KEYS.map((p) => ({
  ...p,
  gatewayId: `AUTH_${p.id.toUpperCase()}_CLIENT_ID`,
  gatewaySecret: `AUTH_${p.id.toUpperCase()}_CLIENT_SECRET`,
}));

/** The secrets a run makes for one run only, never kept. */
const NOT_KEPT = new Set(["SETUP_TOKEN"]);

const { values: flags } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    host: { type: "string" },
    account: { type: "string" },
    prefix: { type: "string" },
    images: { type: "string" },
    "image-source": { type: "string" },
    "rate-limit-namespace": { type: "string" },
    acceptance: { type: "boolean" },
    "new-claim": { type: "boolean", default: false },
    rotate: { type: "string", multiple: true, default: [] },
    config: { type: "string", default: join(root, "githost.config.jsonc") },
    // The gateway's resources as JSON, in place of apps/gateway/resources.ts's (tests).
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
    // Which of the folder's environments this instance's files are: githost-auth.<env>.env and
    // githost-gateway.<env>.env. A staging instance's keys never touch production's.
    env: { type: "string", default: "prod" },
    // The environment whose auth file the sign-in pairs come from, when not --env's own: a staging
    // instance can sign in through production's Google client (its callback added there).
    "auth-env": { type: "string" },
    // Only these providers (comma-separated), though the auth file has others: a GitHub app's
    // single callback can't serve a second host.
    "sign-in": { type: "string" },
    // After the deploy, the checks (scripts/selfhost/check.ts) against the instance, ending in a
    // summary with no secrets. On by default with --acceptance; --no-check skips them.
    check: { type: "boolean" },
    yes: { type: "boolean", short: "y", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  // --no-acceptance turns the acceptance interface back off.
  allowNegative: true,
});

const dryRun = flags["dry-run"];
// The selfhost suite's quick runs (a dry run only): no web build and no `cf deploy --dry-run`,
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
/** Docker is running here: `cf deploy` builds an image it isn't given from its Dockerfile. */
const dockerRunning = (): boolean =>
  spawnSync("docker", ["info"], { stdio: "ignore", timeout: 20_000 }).status ===
  0;
/** An account id as output shows it: enough to tell accounts apart, not the whole id. */
const masked = (id: string | undefined): string =>
  id === undefined || id === "" ? "(none)" : `${id.slice(0, 4)}…`;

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
const nsFlag = given(flags["rate-limit-namespace"]);
if (nsFlag !== undefined) {
  if (!/^[1-9][0-9]*$/.test(nsFlag))
    fail(`--rate-limit-namespace ${nsFlag}: a positive whole number.`);
  cfg.rateLimitNamespace = nsFlag;
}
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
for (const k of flags.rotate)
  if (!ROTATABLE.includes(k))
    fail(
      `--rotate ${k}: only ${ROTATABLE.join(", ")} (a provider's client secret comes from the provider: docs/selfhost/index.md, "Rotating secrets").`,
    );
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
const varsWrong = varsRefusal(cfg.vars);
if (varsWrong !== undefined) fail(varsWrong);
const rotate = new Set(flags.rotate);
if (
  cfg.sourceRepo !== undefined &&
  !/^https:\/\/[^\s/]+\/\S+$/.test(cfg.sourceRepo)
)
  fail(
    `sourceRepo "${cfg.sourceRepo}" must be a repository's https:// URL (its docs' source links go there).`,
  );
if (!(SECRETS_ENVS as readonly string[]).includes(flags.env))
  fail(`--env ${flags.env}: one of ${SECRETS_ENVS.join(", ")}.`);
const secretsEnv = flags.env as SecretsEnv;
if (flags.check === true && !cfg.acceptance)
  fail(
    "--check needs the acceptance interface (--acceptance): the checks sign in with its token.",
  );
const authEnvFlag = given(flags["auth-env"]) ?? secretsEnv;
if (!(SECRETS_ENVS as readonly string[]).includes(authEnvFlag))
  fail(`--auth-env ${authEnvFlag}: one of ${SECRETS_ENVS.join(", ")}.`);
const authEnv = authEnvFlag as SecretsEnv;
const signInOnly = given(flags["sign-in"])
  ?.split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "");
for (const id of signInOnly ?? [])
  if (!PROVIDERS.some((p) => p.id === id))
    fail(`--sign-in ${id}: one of ${PROVIDERS.map((p) => p.id).join(", ")}.`);
// A provider's client id is a secret: none is committed, or kept in this config.
for (const id of ["github", "google", "oidc"] as const) {
  const block: object | undefined = cfg.signin?.[id];
  if (block !== undefined && "clientId" in block)
    fail(
      `signin.${id}.clientId: a client id is a secret, kept in the secrets folder with its client secret. Move it to ${envFileName("auth", secretsEnv)} as ${id.toUpperCase()}_CLIENT_ID (docs/selfhost/signin.md), and remove it from ${flags.config}.`,
    );
}
// The secrets folder: outside the checkout. A dry run writes only to its own (beside its pretend
// account), and reads one it's given without writing to it.
const secretsDirFlag = given(flags["secrets-dir"]);
const secretsDir =
  secretsDirFlag ?? (dryRun ? `${flags.state}.secrets` : defaultSecretsDir());
const secretsWritable = !dryRun || secretsDirFlag === undefined;
if (!dryRun && inside(secretsDir, root))
  fail(
    `--secrets-dir ${secretsDir} is inside the checkout: secrets are kept outside it, so no commit or copy of the checkout carries them.`,
  );
const authFile = join(secretsDir, envFileName("auth", authEnv));
const gatewayFile = join(secretsDir, envFileName("gateway", secretsEnv));
// GHCR's read:packages token, for private image packages (CI): GITHOST_GHCR_USER and
// GITHOST_GHCR_TOKEN. Without one, the images are pulled anonymously, or built with Docker
// (step 5). Used only for the registry's token endpoint; never written.
const ghcrUser = given(process.env.GITHOST_GHCR_USER);
const ghcrToken = given(process.env.GITHOST_GHCR_TOKEN);
if (ghcrToken !== undefined && ghcrUser === undefined)
  fail(
    "GITHOST_GHCR_TOKEN is set without GITHOST_GHCR_USER: set it to the GitHub user the token belongs to.",
  );
const allCreds = providerCredentials(authFile);
if ("error" in allCreds) fail(allCreds.error);
const creds = allCreds;
if (signInOnly !== undefined) {
  for (const id of signInOnly)
    if (!creds.on.some((c) => c.keys.id === id))
      fail(
        `--sign-in ${id}: ${authFile} has no ${id.toUpperCase()}_CLIENT_ID and ${id.toUpperCase()}_CLIENT_SECRET.`,
      );
  const off = creds.on.filter((c) => !signInOnly.includes(c.keys.id));
  creds.on = creds.on.filter((c) => signInOnly.includes(c.keys.id));
  if (off.length > 0)
    say(
      `  sign-in: only ${signInOnly.join(", ")} (--sign-in); ${off.map((c) => c.keys.id).join(", ")} in ${envFileName("auth", authEnv)} left off`,
    );
}
const providersOn = new Set(creds.on.map((c) => c.keys.id));
if (providersOn.has("oidc") && (cfg.signin?.oidc?.issuer ?? "") === "")
  fail(
    `${authFile} has OIDC_CLIENT_ID and OIDC_CLIENT_SECRET, but signin.oidc.issuer isn't set in ${flags.config}: OIDC sign-in needs its issuer.`,
  );
if (!providersOn.has("oidc") && (cfg.signin?.oidc?.issuer ?? "") !== "")
  say(
    `  ⚠ signin.oidc.issuer is set, but ${authFile} has no OIDC_CLIENT_ID and OIDC_CLIENT_SECRET: OIDC sign-in is off.`,
  );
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
// From the checkout's root, which holds no cloudflare.config.ts (each app's folder does, and cf
// loads it first there). The profile is the second guard: realCf sets it on every call.
const profile = authProfile();
const who = await cf.run(["auth", "whoami", "--json"]);
const whoami =
  who.code === 0
    ? jsonOf<{
        authenticated?: boolean;
        error?: string;
        accounts?: { id: string; name: string }[];
      }>(who, "cf auth whoami")
    : {};
if (whoami.authenticated !== true)
  fail(
    `cf's profile ${profile} isn't signed in (cf said: ${who.code === 0 ? (whoami.error ?? "not authenticated") : said(who)}). Run \`cf auth create ${profile}\` (from this checkout: \`pnpm exec cf auth create ${profile}\`), then rerun.`,
  );
const accounts = whoami.accounts ?? [];
// The account that holds the host's zone: the only one a Worker can take the hostname on. A
// profile signed in to another account is refused here, before anything is created.
const zoneOf = async (): Promise<
  { name: string; account: { id: string; name?: string } } | undefined
> => {
  const labels = host.split(".");
  for (let i = 0; i <= labels.length - 2; i++) {
    const name = labels.slice(i).join(".");
    const z = await cf.run(["zones", "list", "--name", name]);
    if (z.code !== 0) fail(`cf zones list --name ${name} failed:\n${said(z)}`);
    const zones = jsonOf<
      | { name: string; account: { id: string; name?: string } }[]
      | { result?: { name: string; account: { id: string; name?: string } }[] }
    >(z, "cf zones list");
    const list = Array.isArray(zones) ? zones : (zones.result ?? []);
    const found = list.find((x) => x.name === name);
    if (found !== undefined) return found;
  }
  return undefined;
};
const zone = await zoneOf();
if (zone === undefined)
  fail(
    `cf's profile ${profile} reaches no zone for ${host}: it's signed in to an account that doesn't hold ${host.split(".").slice(-2).join(".")}. Sign it in to the one that does: \`cf auth create ${profile}\`.`,
  );
if (
  cfg.accountId !== undefined &&
  cfg.accountId !== "" &&
  cfg.accountId !== zone.account.id
)
  fail(
    `${zone.name} is on account ${masked(zone.account.id)}, not ${masked(cfg.accountId)} (--account or ${flags.config}): a Worker takes a hostname only on its zone's account.`,
  );
if (accounts.some((a) => a.id === zone.account.id))
  cfg.accountId = zone.account.id;
// Bind the profile to this checkout, so a `cf` run by hand here signs in as the deploy does, not
// with the machine's default login. Idempotent: binding it again changes nothing.
if (!dryRun) {
  const a = await cf.run(["auth", "activate", profile, root]);
  if (a.code !== 0) fail(`cf auth activate ${profile} failed:\n${said(a)}`);
}
if (
  cfg.accountId !== undefined &&
  cfg.accountId !== "" &&
  !accounts.some((a) => a.id === cfg.accountId)
)
  fail(
    `account ${masked(cfg.accountId)} (githost.config.jsonc) isn't one this login can use.`,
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
say(
  `  ${accountName} (${masked(cfg.accountId)}), through cf's profile ${profile}`,
);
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
  // An instance with eventShards from before one queue each: its shard queues drain through
  // consumers of their own, kept like the template's queues until eventShards goes.
  const resourcesFlag = given(flags.resources);
  const { resources: template, draining } = drainShards(
    resourcesFlag !== undefined
      ? (JSON.parse(readFileSync(resourcesFlag, "utf8")) as GatewayResources)
      : gatewayResources("production"),
    cfg.eventShards,
  );
  const templateName =
    resourcesFlag !== undefined
      ? relative(root, resourcesFlag)
      : "apps/gateway/resources.ts";
  if (draining.length > 0)
    say(
      `\n  ⚠ eventShards is set: githost no longer shards its queues, so nothing sends to ${draining
        .map(rn)
        .join(
          ", ",
        )}.\n    Their consumers stay while they drain. Once each shows no backlog (dashboard › Queues),\n    remove eventShards from ${flags.config} and run again: their consumers go, and the queues are listed as unused (--prune deletes them).`,
    );
  const res = resourcesOf(template);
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
  const [r2] = res.r2;
  if (r2 === undefined)
    fail(
      `${templateName} declares no R2 bucket: the deploy record lives in one.`,
    );
  const bucket = rn(r2);
  const gatewayName = rn(GATEWAY);
  const webName = rn(WEB);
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
  const queuesArgs = (page: number) => [
    "queues",
    "list",
    "--page",
    String(page),
    "--per-page",
    "100",
  ];
  for (const args of [
    ["r2", "buckets", "list"],
    recordArgs,
    secretsArgs(gatewayName),
    secretsArgs(webName),
    ...res.d1.map((d) => d1ListArgs(rn(d.name))),
    ...res.r2.flatMap((b) => [
      ["r2", "buckets", "get", rn(b)],
      ["r2", "buckets", "lifecycle", "get", rn(b)],
    ]),
    queuesArgs(1),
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
  /** The gateway's secrets' names, or undefined when it doesn't exist yet. */
  const secretsOf = async (
    worker: string,
  ): Promise<Set<string> | undefined> => {
    const list = await found<{ name: string }[]>(secretsArgs(worker));
    return list === undefined ? undefined : new Set(list.map((x) => x.name));
  };
  const gwSecretsBefore = await secretsOf(gatewayName);
  const instanceExists = deployed !== null || gwSecretsBefore !== undefined;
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
  // Accounts that hold a login this release reserves: one D1 query on the accounts read copy.
  const accountsDb = res.d1.find((d) => d.binding === "accounts");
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
      // Its writer Durable Object creates the table on first use: none yet holds no logins.
    } else if (!isNotFound(q) && !/no such table: accounts\b/.test(said(q)))
      fail(
        `cf d1 query ${rn(accountsDb.name)} (accounts holding reserved logins) failed:\n${said(q)}`,
      );
  }
  // The storage epoch: a directory still in the Registry DO moves by backup and restore, never in
  // place (scripts/selfhost/epoch.ts). One or two D1 queries.
  if (accountsDb !== undefined && accountsDbId !== undefined) {
    const read = async (sql: string, what: string) => {
      const q = await run(["d1", "query", accountsDbId, "--sql", sql]);
      if (q.code === 0)
        return (
          JSON.parse(q.stdout) as { results?: Record<string, unknown>[] }[]
        ).flatMap((r) => r.results ?? []);
      if (isNotFound(q)) return [];
      return fail(
        `cf d1 query ${rn(accountsDb.name)} (${what}) failed:\n${said(q)}`,
      );
    };
    const tables = (await read(TABLES_QUERY, "its tables")).map((r) =>
      String(r.name),
    );
    const epoch = tables.includes("instance_meta")
      ? (await read(EPOCH_QUERY, "its storage epoch"))[0]?.v
      : undefined;
    const refusal = epochRefusal(
      tables,
      typeof epoch === "string" ? epoch : undefined,
      target.version,
    );
    if (refusal !== undefined) fail(refusal);
  }
  const short = (v: string) => (/^[0-9a-f]{40}$/.test(v) ? v.slice(0, 12) : v);
  say(
    `  ${short(target.version)}${!instanceExists ? " (a new instance)" : deployed !== null ? ` over ${short(deployed.version)}` : " over a version nothing recorded"}`,
  );

  // ---- 2c. Preflight: what would stop the run partway, or shouldn't deploy, said before anything is built ----

  step("Preflight");
  const findings = [
    ...checkCheckout(git, { dryRun }),
    checkR2(r2List, `${accountName} (${masked(cfg.accountId)})`),
    ...(await checkHostname(cfg.host, lookup, { first: !instanceExists })),
  ];
  for (const l of findingLines(findings)) say(`  ${l}`);
  const refusals = findings.filter((f) => f.level === "refuse");
  if (refusals.length > 0)
    fail(
      `${refusals.map((f) => f.message).join("\n\n✗ ")}\n\nNothing was built or created.`,
    );

  // ---- 3. Build ----

  if (!flags["no-build"]) {
    step("Building wire.wasm and the MCP views (the gateway bundles both)");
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
  const d1Ids: Record<string, string> = {};
  if (res.d1.length > 0) {
    for (const d of res.d1) {
      const name = rn(d.name);
      let id = (await d1ByName(name))?.uuid;
      if (id === undefined) {
        id = (
          await mustJson<{ uuid: string }>(["d1", "create", "--name", name])
        ).uuid;
        created.push(`D1 ${name}`);
      }
      d1Ids[name] = id;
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
      say(`  ${name} ${id} (read replication ${repl})`);
    }
  } else say("  none in this release");

  step("R2");
  for (const b of res.r2) {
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
    const want: LifecycleRule[] = LIFECYCLE.map((r) => ({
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
      for (const w of changed) created.push(`R2 lifecycle ${w.id}`);
    }
    for (const r of LIFECYCLE)
      say(
        `  lifecycle ${r.name}: ${r.prefix} after ${r.days} day${r.days > 1 ? "s" : ""}`,
      );
    say("  lifecycle: incomplete multipart uploads aborted after 7 days");
  }

  step("Queues");
  /** Every queue in the account, by name, with its id. */
  const queues = async (): Promise<Map<string, string>> => {
    const all = new Map<string, string>();
    const perPage = 100;
    for (let page = 1; ; page++) {
      const batch = await mustJson<{ queue_id: string; queue_name: string }[]>(
        queuesArgs(page),
      );
      for (const q of batch) all.set(q.queue_name, q.queue_id);
      if (batch.length < perPage) return all;
    }
  };
  const haveQueues = await queues();
  for (const q of res.queues) {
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
  say(`  ${res.queues.map(rn).join(", ")}`);

  // ---- 5. Images ----

  step("Container images");
  const images: Record<string, string> = {};
  if (cfg.images.from === "prebuilt") {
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
    const sourceAuth =
      ghcrToken !== undefined
        ? { token: `${ghcrUser ?? ""}:${ghcrToken}` }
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
    for (const img of res.images) {
      const dockerfile = relative(
        root,
        join(root, "apps/gateway", img.dockerfile),
      );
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
          log: (s) =>
            say(`    ${s.replaceAll(cfg.accountId!, masked(cfg.accountId))}`),
        });
      } catch (e) {
        const msg = (e as Error).message;
        const unreadable =
          /^no image /.test(msg) || /token 40[13]|private package/.test(msg);
        // Not readable without a token (a private package), or not published: built here
        // instead, by the deploy, when Docker is running.
        if (unreadable && ghcrToken === undefined && dockerRunning()) {
          say(
            `  ${img.key}: not readable from ${cfg.images.source} without a token; the deploy builds it with Docker`,
          );
          continue;
        }
        if (unreadable)
          fail(
            `${msg}. CI hasn't published the ${img.key} image for this checkout yet (.github/workflows/images.yml builds it on every push to main that changes it), or the package is private${ghcrToken !== undefined ? " and GITHOST_GHCR_TOKEN's user can't see it" : ""} (GitHub can answer "not found" for both). Make the packages public, start Docker (Docker Desktop or OrbStack) so the deploy builds the images itself, or see docs/selfhost/index.md "Container images".`,
          );
        throw e;
      }
      images[`${img.className}/${img.key}`] =
        `${CF_REGISTRY}/${dstRepo}@${digest}`;
      say(
        `  ${img.key} ${tag} -> ${CF_REGISTRY}/${masked(cfg.accountId)}/${rn(`githost-${img.key}`)}@${digest.slice(0, 19)}…`,
      );
    }
  } else
    say(
      "  built by cf deploy from the Dockerfiles (needs Docker running, for --dry-run too)",
    );

  // ---- 6. The instance, its secrets, and the web UI built for it ----

  step("Secrets");
  // Every value made or given here is kept in the secrets folder (scripts/selfhost/secrets.ts)
  // before the deploy that uploads it: Cloudflare never hands one back.
  const kept = readEnvFile(gatewayFile);
  const gwSecrets = gwSecretsBefore ?? new Set<string>();
  const webSecrets = await secretsOf(webName);
  const put: Record<string, string> = {};
  for (const [k, gen] of Object.entries(GENERATED))
    if (rotate.has(k)) put[k] = gen();
    // A value kept by a run that stopped before its deploy: the same one, not a new one.
    else if (!gwSecrets.has(k)) put[k] = kept[k] ?? gen();
  // A fresh one every run, so nothing long-lived can call the setup route; it answers only to it.
  // Good for 30 minutes (the route checks the prefix), enough for the deploy and the wait for a new
  // domain's certificate; a run that takes longer is rerun, which makes a new one.
  put.SETUP_TOKEN = `${Date.now() + 30 * 60_000}.${randomBytes(32).toString("hex")}`;
  let claim: string | undefined;
  if (
    !gwSecrets.has("ADMIN_CLAIM") ||
    flags["new-claim"] ||
    rotate.has("ADMIN_CLAIM")
  )
    claim = put.ADMIN_CLAIM = randomBytes(24).toString("base64url");
  let acceptanceToken: string | undefined;
  if (
    cfg.acceptance &&
    (!gwSecrets.has("ACCEPTANCE_TOKEN") || rotate.has("ACCEPTANCE_TOKEN"))
  )
    acceptanceToken = put.ACCEPTANCE_TOKEN = randomBytes(32).toString("hex");
  // The providers' credentials, every run, so a value changed in the folder reaches the gateway.
  for (const c of creds.on) {
    const p = PROVIDERS.find((x) => x.id === c.keys.id)!;
    put[p.gatewayId] = c.id;
    put[p.gatewaySecret] = c.secret;
  }
  say(
    `  sign-in: ${creds.on.length > 0 ? creds.on.map((c) => c.keys.id).join(", ") : "no provider"} (from ${authFile})`,
  );
  if (!cfg.acceptance && gwSecrets.has("ACCEPTANCE_TOKEN"))
    say(
      `  ⚠ ACCEPTANCE_TOKEN is set but acceptance is off: remove it with \`pnpm exec cf workers secrets delete ACCEPTANCE_TOKEN --worker ${gatewayName}\`.`,
    );
  const keep = [...gwSecrets].filter((k) => !(k in put));
  for (const k of rotate) if (gwSecrets.has(k)) say(`  rotating ${k}`);
  say(
    `  setting ${Object.keys(put).join(", ")}${keep.length > 0 ? `; keeping ${keep.join(", ")}` : ""}`,
  );
  // What the Worker has that the folder can't give back: an instance from before the folder.
  const lost = keep.filter(
    (k) => k in GENERATED && !(k in kept) && !NOT_KEPT.has(k),
  );
  if (lost.length > 0)
    say(
      `  ⚠ not in ${gatewayFile} (set before the folder kept them): ${lost.join(", ")}. Cloudflare can't hand them back; \`--rotate\` replaces one where that's safe.`,
    );
  const keepNow = Object.fromEntries(
    Object.entries(put).filter(
      ([k]) =>
        !NOT_KEPT.has(k) &&
        !PROVIDERS.some((p) => k === p.gatewayId || k === p.gatewaySecret),
    ),
  );
  if (secretsWritable) {
    writeEnvFile(gatewayFile, keepNow);
    refreshReadme(secretsDir);
    say(`  kept in ${dryRun ? relative(root, gatewayFile) : gatewayFile}`);
  } else
    say(
      `  ${secretsDir}: read only (a dry run writes nothing to a folder it's given); would keep ${Object.keys(keepNow).join(", ")} in ${envFileName("gateway", secretsEnv)}`,
    );
  // This run's uploads reach cf in a file only this user can read, removed as soon as the deploy ends.
  const uploadDir = mkdtempSync(join(tmpdir(), "githost-selfhost-"));
  const rmUpload = () => rmSync(uploadDir, { recursive: true, force: true });
  rmUpload.sync = true;
  cleanup.push(rmUpload);
  const secretsFile = join(uploadDir, "secrets.json");
  writeFileSync(secretsFile, JSON.stringify(put), { mode: 0o600 });
  chmodSync(secretsFile, 0o600);

  step("Instance");
  // What both Workers' cloudflare.config.ts read (scripts/selfhost/instance.ts). The gateway
  // declares exactly the secrets it will have: those it has and those this run puts. cf refuses
  // a declared secret the Worker neither has nor is given, and keeps every secret it isn't given.
  // One folder per instance, by hostname: a staging run never overwrites production's files.
  const instanceDir = join(
    root,
    ".cloudflare",
    dryRun ? "selfhost-dry-run" : "selfhost",
    host,
  );
  mkdirSync(instanceDir, { recursive: true });
  const writeInstance = (name: string, i: Instance): string => {
    const f = join(instanceDir, name);
    writeFileSync(f, JSON.stringify(i, null, 2) + "\n");
    return f;
  };
  const declared = [...new Set([...gwSecrets, ...Object.keys(put)])];
  const instance = resolveInstance(template, {
    cfg,
    providers: providersOn,
    d1Ids,
    images,
    secrets: declared,
  });
  const instanceFile = writeInstance("instance.json", instance);
  // The first deploy, before the web Worker exists: the gateway without WebService.
  const firstFile = writeInstance(
    "instance-first.json",
    resolveInstance(template, {
      cfg,
      providers: providersOn,
      d1Ids,
      images,
      secrets: declared,
      withWeb: false,
    }),
  );
  say(`  ${relative(root, instanceFile)}`);

  // The web UI's Build Output names this instance's Workers, so it's built for it.
  const webDir = join(root, "apps/web");
  const builtFor = webBuildName(webDir);
  if (flags["no-build"] && builtFor === instance.web)
    say(`  web UI: built for ${instance.web} already (--no-build)`);
  else if (quickDryRun)
    say("  web UI: not built (GITHOST_SELFHOST_DEPLOY_CHECK=skip)");
  else {
    step(`Building the web UI for ${instance.web}`);
    const r = await cf.run(["build", "--mode", "production"], {
      cwd: webDir,
      env: {
        [INSTANCE_ENV]: instanceFile,
        // The docs' source links (apps/web/src/lib/docs/sections.ts), fixed at build.
        PUBLIC_SOURCE_REPO: cfg.sourceRepo ?? "",
      },
      show: !dryRun,
    });
    if (r.code !== 0) fail(`cf build (apps/web) failed:\n${said(r)}`);
    if (webBuildName(webDir) !== instance.web)
      fail(
        `apps/web's Build Output names ${webBuildName(webDir) ?? "no Worker"}, not ${instance.web}: its cloudflare.config.ts didn't read the instance (${INSTANCE_ENV}).`,
      );
  }

  // ---- 7. Deploy ----

  step(
    dryRun
      ? "Deploy (cf deploy --dry-run: built and checked, not uploaded)"
      : "Deploy",
  );
  // D1's schema: step 8's POST /-/setup/migrate applies the bundled files (apps/gateway/src/
  // mirror-sync.ts, d1-schema.ts), so nothing is applied here. Until it has, directory writes
  // refuse with 503 "upgrading" and change nothing.
  const gatewayDir = join(root, "apps/gateway");
  const deploy = async (
    what: string,
    d: Omit<Deploy, "worker"> & { worker: string },
  ) => {
    say(`  cf deploy ${what}`);
    const r = await cf.deploy(d);
    // The whole of it, kept: a deploy that fails partway can say why well before its last lines.
    const logFile = join(
      root,
      ".cloudflare/logs",
      `${d.worker}-${new Date().toISOString().replace(/[:.]/g, "-")}.log`,
    );
    mkdirSync(join(logFile, ".."), { recursive: true });
    writeFileSync(logFile, `${r.stdout}\n---- stderr ----\n${r.stderr}`);
    if (r.code !== 0)
      fail(
        `cf deploy (${what}) failed; its whole log: ${relative(root, logFile)}\n${said(r)}`,
      );
  };
  const gateway = (instanceFile: string, withSecrets: boolean) =>
    deploy(`the gateway (${gatewayName})`, {
      dir: gatewayDir,
      worker: gatewayName,
      instance: instanceFile,
      domain: cfg.host,
      ...(withSecrets ? { secretsFile } : {}),
    });
  const web = () =>
    deploy(`the web UI (${webName}, prebuilt)`, {
      dir: webDir,
      worker: webName,
      instance: instanceFile,
      prebuilt: true,
    });
  // The gateway binds the web Worker (WebService) and the web Worker binds the gateway's UiApi
  // entrypoint. The first time, neither exists: deploy the gateway without WEB, then the web UI,
  // then the gateway again. After that, the gateway first (the web UI may call what it adds), then
  // the web UI.
  if (webSecrets === undefined) {
    await gateway(firstFile, true);
    await web();
    await gateway(instanceFile, false);
  } else {
    await gateway(instanceFile, true);
    await web();
  }
  rmUpload();

  // What the release no longer uses: listed every run until pruned (scripts/selfhost/prune.ts).
  const usedNow = usedBy(template, rn);
  const before = usedBefore(deployed, { git, rn });
  const candidates = unused(before, usedNow, deployed?.unused);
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
  // What this instance runs, for the next run's checks: written as soon as the deploy succeeds
  // (that's what runs now, even if the sync below stops early), and again after a prune.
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

  // ---- 8. Migrate ----

  /** What only this run can show, for a run that stops before its summary. */
  const printOnce = () => {
    if (claim !== undefined)
      say(
        `\n  Claim the first administrator account (one use; anyone with this link can claim it):\n  ${origin}/signin/claim?code=${claim}`,
      );
    if (acceptanceToken !== undefined)
      say(
        `\n  ACCEPTANCE_TOKEN: a new one, in ${gatewayFile} (/acceptance/* answers to it).`,
      );
  };
  step("Migrations");
  {
    // The dry run drives the same loop against a stand-in for the route (scripts/selfhost/dry-sync.ts).
    let base = origin;
    if (dryRun) {
      const sync = await startSyncStandIn(
        put.SETUP_TOKEN,
        process.env.GITHOST_SELFHOST_DRY_SYNC,
      );
      cleanup.push(sync.close);
      base = sync.base;
      say(`  POST ${origin}/-/setup/migrate (a stand-in: ${sync.describe})`);
    }
    try {
      const migrated = await migrate(base, put.SETUP_TOKEN, {
        expiresAt: Number(put.SETUP_TOKEN.split(".")[0]),
        say,
        ...(dryRun ? { sleep: async () => {} } : {}),
      });
      say(
        `  every store migrated and filled: ${migrated.length > 0 ? migrated.map(([k]) => k).join(", ") : "none"}`,
      );
    } catch (e) {
      if (!(e instanceof StillFilling)) fail((e as Error).message);
      // Not done, and not reported as done: exit 1 (the record says what's deployed). What this run made and only
      // it can show (the claim link, the acceptance token) is printed now, since the rerun can't.
      printOnce();
      fail(e.message);
    }
  }

  // ---- 9. Done ----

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
  let claimed = null;
  if (!dryRun) claimed = await signinStatus(origin);
  if (claim !== undefined && !dryRun && claimed === null) {
    say(
      "\n  This release has no claim page yet (GET /api/signin doesn't answer). Rerun with --new-claim after upgrading to one;",
    );
    say(
      "  until then, `pnpm selfhost --acceptance` prints an administrator token for the API.",
    );
  } else if (claim !== undefined) {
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
  if (acceptanceToken !== undefined)
    say(
      `\n  ACCEPTANCE_TOKEN: a new one, in ${gatewayFile} (/acceptance/* answers to it).`,
    );
  const configured = PROVIDERS.filter((p) => providersOn.has(p.id));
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
        `  Back up what you want first (\`pnpm exec wrangler d1 export ${leftover.d1[0]} --remote --output ${leftover.d1[0]}.sql\` in apps/gateway),`,
      );
    say("  then rerun with --prune to delete them.");
  } else if (flags.prune && named.length === 0)
    say("\n  --prune: nothing this release no longer uses.");
  // The checks, against what was just deployed: the battery, the push limits, subrequest counts,
  // the rate limiter. Their summary holds no secrets (scripts/selfhost/check.ts).
  const checkArgs = [
    "--host",
    host,
    "--env",
    secretsEnv,
    ...(secretsDirFlag !== undefined ? ["--secrets-dir", secretsDir] : []),
  ];
  if (flags.check ?? cfg.acceptance) {
    step("Checks");
    if (dryRun)
      say(
        `  a dry run deploys nothing to check; the real run ends with: node scripts/selfhost/check.ts ${checkArgs.join(" ")}`,
      );
    else {
      const c = spawnSync(
        process.execPath,
        [join(root, "scripts/selfhost/check.ts"), ...checkArgs],
        { stdio: "inherit" },
      );
      if (c.status !== 0) process.exitCode = 1;
    }
  }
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
          { log: dry.log, created, put: Object.keys(put) },
          null,
          2,
        ),
      );
  }
} finally {
  await finish();
}

/**
 * POST /-/setup/migrate (the D1 sync: each writer DO migrates its database and copies one bounded
 * batch) until it reports `pending: 0`. Until then reads may see a partial copy, so the deploy isn't
 * done. Retries while a new domain comes up. Returns each writer's last status.
 */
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

/** The Worker name in apps/web's Build Output, or undefined when there's none. */
function webBuildName(webDir: string): string | undefined {
  const f = join(
    webDir,
    ".cloudflare/output/v1/workers/default/worker.config.json",
  );
  if (!existsSync(f)) return undefined;
  return (JSON.parse(readFileSync(f, "utf8")) as { name?: string }).name;
}
