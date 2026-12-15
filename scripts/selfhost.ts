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
//                 [--secrets-dir DIR]  (the secrets folder; default ~/.config/githost/secrets: the sign-in
//                                       providers' credentials in githost-auth.prod.env, the gateway's keys
//                                       in githost-gateway.prod.env; scripts/selfhost/secrets.ts)
//
// Every step finds what exists before creating anything, so rerunning is safe, and rerunning after
// `git pull` is the upgrade. In order:
//   1. the instance's settings (githost.config.jsonc: asked for once, then read)
//   2. the Cloudflare account (wrangler whoami), and the version the instance runs: refuses to go
//      past a required stop it hasn't run (scripts/selfhost/stops.ts), or over accounts whose
//      logins this release reserves (scripts/selfhost/reserved.ts); then the preflight, read-only
//      (scripts/selfhost/preflight.ts): refuses uncommitted changes to tracked files, an account
//      without R2, and a first deploy onto a hostname that already has a DNS record; warns off a
//      release tag, or when the hostname's zone isn't on Cloudflare's nameservers
//   3. build what deploys: wire.wasm and the web UI
//   4. D1 databases, the R2 bucket and its lifecycle rules, queues (all read from
//      apps/gateway/wrangler.production.jsonc, so a binding added there is created next run)
//   5. container images: CI's prebuilt image for this checkout, copied into the account's registry
//      and pinned by digest (or built with Docker, --images docker)
//   6. render the instance's wrangler configs; generate the secrets that don't exist yet
//   7. deploy the gateway and the web UI (Durable Objects and containers deploy with the gateway)
//   8. migrate: ask the deployed gateway to bring every store's schema up to date
//   9. record the version it deployed (in the instance's bucket), print the URL, the first-admin
//      claim link, and what to register with sign-in providers
//
// --dry-run runs all of it against a recording stand-in for wrangler's account commands and a local
// stand-in registry, and runs `wrangler deploy --dry-run` on the generated configs: everything short
// of uploading. Its pretend account persists in .wrangler/selfhost-dry-run.json, so a second dry run
// shows what a rerun would do (nothing new).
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
import {
  PROVIDER_KEYS,
  defaultSecretsDir,
  envFileName,
  inside,
  providerCredentials,
  readEnvFile,
  refreshReadme,
  writeEnvFile,
} from "./selfhost/secrets.ts";
import { vapidKeysSync } from "./vapid-keys.ts";
import { startRegistry } from "./selfhost/dry-registry.ts";
import {
  copyImage,
  dirtyInputs,
  imageTag,
  registry,
  root,
} from "./selfhost/images.ts";
import { parseJsonc } from "./selfhost/jsonc.ts";
import {
  GENERATED_HEADER,
  renamer,
  renderGateway,
  drainShards,
  renderWeb,
  resourcesOf,
  type BuiltWeb,
  type Template,
} from "./selfhost/render.ts";
import { startSyncStandIn } from "./selfhost/dry-sync.ts";
import { StillFilling, migrate } from "./selfhost/migrate.ts";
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
import {
  dryLookup,
  isNotFound,
  said,
  realWrangler,
  recordingWrangler,
  type RunOptions,
} from "./selfhost/wrangler.ts";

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
    acceptance: { type: "boolean" },
    "new-claim": { type: "boolean", default: false },
    rotate: { type: "string", multiple: true, default: [] },
    config: { type: "string", default: join(root, "githost.config.jsonc") },
    template: {
      type: "string",
      default: join(root, "apps/gateway/wrangler.production.jsonc"),
    },
    state: {
      type: "string",
      default: join(root, ".wrangler/selfhost-dry-run.json"),
    },
    "no-build": { type: "boolean", default: false },
    deployed: { type: "string" },
    prune: { type: "boolean", default: false },
    "accept-reserved": { type: "boolean", default: false },
    // The secrets folder (scripts/selfhost/secrets.ts); a dry run only reads one it's given.
    "secrets-dir": { type: "string" },
    yes: { type: "boolean", short: "y", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  // --no-acceptance turns the acceptance interface back off.
  allowNegative: true,
});

const dryRun = flags["dry-run"];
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
for (const k of flags.rotate)
  if (!ROTATABLE.includes(k))
    fail(
      `--rotate ${k}: only ${ROTATABLE.join(", ")} (a provider's client secret comes from the provider: \`pnpm exec wrangler secret put\`).`,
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
const rotate = new Set(flags.rotate);
// A provider's client id is a secret now: none is committed, or kept in this config.
for (const id of ["github", "google", "oidc"] as const) {
  const block: object | undefined = cfg.signin?.[id];
  if (block !== undefined && "clientId" in block)
    fail(
      `signin.${id}.clientId: a client id is a secret, kept in the secrets folder with its client secret. Move it to ${envFileName("auth", "prod")} as ${id.toUpperCase()}_CLIENT_ID (docs/selfhost/signin.md), and remove it from ${flags.config}.`,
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
const authFile = join(secretsDir, envFileName("auth", "prod"));
const gatewayFile = join(secretsDir, envFileName("gateway", "prod"));
const creds = providerCredentials(authFile);
if ("error" in creds) fail(creds.error);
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
const origin = `https://${cfg.host}`;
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
const dry = dryRun
  ? recordingWrangler({ stateFile: flags.state, ...givenAccountOpt })
  : undefined;
const wr = dry ?? realWrangler(givenAccountOpt);
// The dry run's DNS is its pretend account's, so it never depends on the network.
const lookup = dry !== undefined ? dryLookup(dry.state) : dnsLookup();
if (dryRun) mkdirSync(join(flags.state, ".."), { recursive: true });
const who = await wr.run(["whoami", "--json"]);
if (who.code !== 0)
  fail(
    "wrangler isn't logged in. Run `pnpm exec wrangler login` in apps/gateway (or set CLOUDFLARE_API_TOKEN), then rerun.",
  );
const accounts =
  (JSON.parse(who.stdout) as { accounts?: { id: string; name: string }[] })
    .accounts ?? [];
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
wr.setAccount(cfg.accountId);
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

// Stops the dry run's registries and removes the secrets file whatever happens next.
const cleanup: { (): unknown; sync?: boolean }[] = [];
const finish = async () => {
  for (const f of cleanup.reverse()) await f();
};
process.on("exit", () => {
  for (const f of cleanup) if (f.sync === true) f();
});

try {
  // An instance with eventShards from before one queue each: its shard queues drain through
  // consumers of their own, kept like the template's queues until eventShards goes.
  const { template, draining } = drainShards(
    parseJsonc<Template>(
      readFileSync(flags.template, "utf8"),
      relative(root, flags.template),
    ),
    cfg.eventShards,
  );
  if (draining.length > 0)
    say(
      `\n  ⚠ eventShards is set: githost no longer shards its queues, so nothing sends to ${draining
        .map(rn)
        .join(
          ", ",
        )}.\n    Their consumers stay while they drain. Once each shows no backlog (dashboard, or \`wrangler queues info\`),\n    remove eventShards from ${flags.config} and run again: their consumers go, and the queues are listed as unused (--prune deletes them).`,
    );
  const res = resourcesOf(template);
  const created: string[] = [];
  const must = async (args: string[], opts?: RunOptions) => {
    const r = await wr.run(args, opts);
    if (r.code !== 0) fail(`wrangler ${args.join(" ")} failed:\n${said(r)}`);
    return r;
  };
  /** Exists? true / false; any other failure stops the command. */
  const exists = async (args: string[]): Promise<boolean> => {
    const r = await wr.run(args);
    if (r.code === 0) return true;
    if (isNotFound(r)) return false;
    fail(`wrangler ${args.join(" ")} failed:\n${said(r)}`);
  };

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
      `${relative(root, flags.template)} declares no R2 bucket: the deploy record lives in one.`,
    );
  const bucket = rn(r2);
  const gatewayName = rn(template.name);
  const recordPath = `${bucket}/${RECORD_KEY}`;
  // Read-only, and first: without R2 every R2 call fails, the record's read below included (2c says so).
  const r2List = await wr.run(["r2", "bucket", "list"]);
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
    const r = await wr.run([
      "r2",
      "object",
      "get",
      recordPath,
      "--remote",
      "--pipe",
    ]);
    if (r.code === 0) {
      try {
        deployed = JSON.parse(r.stdout) as DeployedRecord;
      } catch {
        fail(
          `${recordPath} isn't the record \`pnpm selfhost\` writes:\n${r.stdout.slice(0, 200)}`,
        );
      }
    } else if (!isNotFound(r))
      fail(`wrangler r2 object get ${recordPath} failed:\n${said(r)}`);
  }
  const instanceExists =
    deployed !== null ||
    (await exists([
      "secret",
      "list",
      "--name",
      gatewayName,
      "--format",
      "json",
    ]));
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
  if (instanceExists && accountsDb !== undefined) {
    const q = await wr.run([
      "d1",
      "execute",
      rn(accountsDb.name),
      "--remote",
      "--json",
      "--command",
      reservedQuery(),
    ]);
    if (q.code === 0) {
      const refusal = reservedRefusal(reservedTaken(rowsOf(q.stdout)));
      if (refusal !== undefined && flags["accept-reserved"] !== true)
        fail(refusal);
      if (refusal !== undefined)
        say(`  ⚠ --accept-reserved: ${refusal.split("\n")[0]}`);
    } else if (!isNotFound(q))
      fail(
        `wrangler d1 execute ${rn(accountsDb.name)} (accounts holding reserved logins) failed:\n${said(q)}`,
      );
  }
  const short = (v: string) => (/^[0-9a-f]{40}$/.test(v) ? v.slice(0, 12) : v);
  say(
    `  ${short(target.version)}${!instanceExists ? " (a new instance)" : deployed !== null ? ` over ${short(deployed.version)}` : " over a version nothing recorded"}`,
  );

  // ---- 2c. Preflight: what would stop the run partway, or shouldn't deploy, said before anything is built ----

  step("Preflight");
  const findings = [
    ...checkCheckout(git, { dryRun }),
    checkR2(r2List, `${accountName} (${cfg.accountId})`),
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
    step("Building wire.wasm and the web UI");
    const { buildWasm, buildWeb, lock, all } = await import("./build.ts");
    const unlock = await lock();
    try {
      await all([buildWasm(), buildWeb()]);
    } finally {
      unlock();
    }
  }

  // ---- 4. Resources ----

  step("D1 databases");
  const d1Ids: Record<string, string> = {};
  if (res.d1.length > 0) {
    const list = async (): Promise<{ name: string; uuid: string }[]> =>
      JSON.parse((await must(["d1", "list", "--json"])).stdout) as {
        name: string;
        uuid: string;
      }[];
    let have = await list();
    for (const d of res.d1) {
      const name = rn(d.name);
      if (!have.some((x) => x.name === name)) {
        await must(["d1", "create", name]);
        created.push(`D1 ${name}`);
        have = await list();
      }
      const id = have.find((x) => x.name === name)?.uuid ?? "";
      d1Ids[name] = id;
      if (id === "") fail(`D1 ${name} was created but isn't listed`);
      // Read replication spreads reads over regions (docs/selfhost/deploy.md). wrangler shows the setting but
      // has no command to change it, so this is one API call with wrangler's credentials. Without
      // it every read goes to the primary, which is correct, so a failure only warns.
      const info = JSON.parse(
        (await must(["d1", "info", name, "--json"])).stdout,
      ) as { read_replication?: { mode?: string } };
      let repl = info.read_replication?.mode ?? "disabled";
      if (repl !== "auto") {
        try {
          await wr.api(
            "PUT",
            `/accounts/${cfg.accountId}/d1/database/${d1Ids[name]}`,
            { read_replication: { mode: "auto" } },
          );
          created.push(`D1 ${name} read replication`);
          repl = "auto";
        } catch (e) {
          say(
            `  ⚠ ${name}: couldn't turn on read replication (${(e as Error).message}); reads all go to the primary. The database's Settings in the dashboard can turn it on.`,
          );
        }
      }
      say(`  ${name} ${d1Ids[name]} (read replication ${repl})`);
    }
  } else say("  none in this release");

  step("R2");
  for (const b of res.r2) {
    const name = rn(b);
    if (!(await exists(["r2", "bucket", "info", name, "--json"]))) {
      await must(["r2", "bucket", "create", name]);
      created.push(`R2 bucket ${name}`);
    }
    say(`  bucket ${name}`);
    const listed = (
      await must(["r2", "bucket", "lifecycle", "list", name])
    ).stdout.replace(
      new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"),
      "",
    );
    const rules = [...listed.matchAll(/^name:\s+(.+?)\s*$/gm)].map((m) => m[1]);
    for (const r of LIFECYCLE) {
      if (!rules.includes(r.name)) {
        await must([
          "r2",
          "bucket",
          "lifecycle",
          "add",
          name,
          r.name,
          r.prefix,
          "--expire-days",
          String(r.days),
          "--force",
        ]);
        created.push(`R2 lifecycle ${r.name}`);
      }
      say(
        `  lifecycle ${r.name}: ${r.prefix} after ${r.days} day${r.days > 1 ? "s" : ""}`,
      );
    }
    // R2's default rule aborts incomplete multipart uploads after 7 days; artifacts and caches
    // upload in parts and depend on it (docs/using/ci.md, "Caches"). Put one back if it's gone.
    if (!/Abort incomplete multipart/i.test(listed)) {
      await must([
        "r2",
        "bucket",
        "lifecycle",
        "add",
        name,
        "abort-multipart",
        "",
        "--abort-multipart-days",
        "7",
        "--force",
      ]);
      created.push("R2 lifecycle abort-multipart");
    }
    say("  lifecycle: incomplete multipart uploads aborted after 7 days");
  }

  step("Queues");
  for (const q of res.queues) {
    const name = rn(q);
    if (!(await exists(["queues", "info", name]))) {
      await must(["queues", "create", name]);
      created.push(`queue ${name}`);
    }
  }
  say(`  ${res.queues.map(rn).join(", ")}`);

  // ---- 5. Images ----

  step("Container images");
  const images: Record<string, string> = {};
  if (cfg.images.from === "prebuilt") {
    const creds = JSON.parse(
      (
        await must([
          "containers",
          "registries",
          "credentials",
          CF_REGISTRY,
          "--push",
          "--pull",
          "--json",
        ])
      ).stdout,
    ) as { username?: string; password: string };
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
    for (const img of res.images) {
      const dockerfile = relative(
        root,
        join(root, "apps/gateway", img.dockerfile!),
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
      "  built by wrangler from the Dockerfiles at deploy (needs Docker running)",
    );

  // ---- 6. Configs and secrets ----

  step("Configuration");
  const suffix = dryRun ? "selfhost-dry-run" : "selfhost";
  const gatewayDir = join(root, "apps/gateway");
  const webDir = join(root, "apps/web/dist/server");
  const gatewayCfgName = `wrangler.${suffix}.jsonc`;
  const writeCfg = (
    dir: string,
    name: string,
    from: string,
    obj: unknown,
  ): string => {
    writeFileSync(
      join(dir, name),
      GENERATED_HEADER(from) + JSON.stringify(obj, null, 2) + "\n",
    );
    return name;
  };
  const gw = renderGateway(template, {
    cfg,
    d1Ids,
    images,
    providers: providersOn,
  });
  writeCfg(gatewayDir, gatewayCfgName, relative(root, flags.template), gw);
  const gwBoot = renderGateway(template, {
    cfg,
    d1Ids,
    images,
    providers: providersOn,
    withWeb: false,
  });
  writeCfg(
    gatewayDir,
    `wrangler.${suffix}-first.jsonc`,
    relative(root, flags.template),
    gwBoot,
  );
  const builtWeb = join(webDir, "wrangler.json");
  if (!existsSync(builtWeb))
    fail(
      "apps/web/dist/server/wrangler.json is missing: the web UI hasn't been built (drop --no-build).",
    );
  const webCfgName = writeCfg(
    webDir,
    `wrangler.${suffix}.json`,
    "apps/web/dist/server/wrangler.json",
    renderWeb(JSON.parse(readFileSync(builtWeb, "utf8")) as BuiltWeb, { cfg }),
  );
  say(`  apps/gateway/${gatewayCfgName}`);
  say(`  apps/web/dist/server/${webCfgName}`);

  step("Secrets");
  const secretNames = async (
    dir: string,
    cfgName: string,
  ): Promise<{ exists: boolean; names: Set<string> }> => {
    const r = await wr.run(
      ["secret", "list", "--format", "json", "-c", cfgName],
      { cwd: dir },
    );
    if (r.code === 0)
      return {
        exists: true,
        names: new Set(
          (JSON.parse(r.stdout) as { name: string }[]).map((s) => s.name),
        ),
      };
    if (isNotFound(r)) return { exists: false, names: new Set() };
    fail(`wrangler secret list failed:\n${said(r)}`);
  };
  const gwSecrets = await secretNames(gatewayDir, gatewayCfgName);
  const webSecrets = await secretNames(webDir, webCfgName);
  // Every value made here is kept in the secrets folder (scripts/selfhost/secrets.ts) before the
  // deploy that uploads it: Cloudflare never hands one back.
  const kept = readEnvFile(gatewayFile);
  const put: Record<string, string> = {};
  for (const [k, gen] of Object.entries(GENERATED))
    if (rotate.has(k)) put[k] = gen();
    // A value kept by a run that stopped before its deploy: the same one, not a new one.
    else if (!gwSecrets.names.has(k)) put[k] = kept[k] ?? gen();
  // A fresh one every run, so nothing long-lived can call the setup route; it answers only to it.
  // Good for 30 minutes (the route checks the prefix), enough for the deploy and the wait for a new
  // domain's certificate; a run that takes longer is rerun, which makes a new one.
  put.SETUP_TOKEN = `${Date.now() + 30 * 60_000}.${randomBytes(32).toString("hex")}`;
  let claim: string | undefined;
  if (
    !gwSecrets.names.has("ADMIN_CLAIM") ||
    flags["new-claim"] ||
    rotate.has("ADMIN_CLAIM")
  )
    claim = put.ADMIN_CLAIM = randomBytes(24).toString("base64url");
  let acceptanceToken: string | undefined;
  if (
    cfg.acceptance &&
    (!gwSecrets.names.has("ACCEPTANCE_TOKEN") || rotate.has("ACCEPTANCE_TOKEN"))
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
  for (const k of res.secrets)
    if (!gwSecrets.names.has(k) && !(k in put))
      say(`  ⚠ ${k} is required by the template and isn't set`);
  if (!cfg.acceptance && gwSecrets.names.has("ACCEPTANCE_TOKEN"))
    say(
      `  ⚠ ACCEPTANCE_TOKEN is set but acceptance is off: remove it with \`pnpm exec wrangler secret delete ACCEPTANCE_TOKEN -c ${gatewayCfgName}\` in apps/gateway.`,
    );
  const keeping = [...gwSecrets.names].filter((k) => !(k in put));
  for (const k of rotate) if (gwSecrets.names.has(k)) say(`  rotating ${k}`);
  say(
    `  setting ${Object.keys(put).join(", ")}${keeping.length > 0 ? `; keeping ${keeping.join(", ")}` : ""}`,
  );
  // What the Worker has that the folder can't give back: an instance from before the folder.
  const lost = keeping.filter((k) => k in GENERATED && !(k in kept));
  if (lost.length > 0)
    say(
      `  ⚠ not in ${gatewayFile} (set before the folder kept them): ${lost.join(", ")}. Cloudflare can't hand them back; \`--rotate\` replaces one where that's safe.`,
    );
  const keep = Object.fromEntries(
    Object.entries(put).filter(
      ([k]) =>
        !NOT_KEPT.has(k) &&
        !PROVIDERS.some((p) => k === p.gatewayId || k === p.gatewaySecret),
    ),
  );
  if (secretsWritable) {
    writeEnvFile(gatewayFile, keep);
    refreshReadme(secretsDir);
    say(`  kept in ${gatewayFile}`);
  } else
    say(
      `  ${secretsDir}: read only (a dry run writes nothing to a folder it's given); would keep ${Object.keys(keep).join(", ")} in ${envFileName("gateway", "prod")}`,
    );
  // Secrets reach wrangler in a file only this user can read, removed as soon as the deploy ends.
  const uploadDir = mkdtempSync(join(tmpdir(), "githost-selfhost-"));
  const rmSecrets = () => rmSync(uploadDir, { recursive: true, force: true });
  rmSecrets.sync = true;
  cleanup.push(rmSecrets);
  const secretsFile = join(uploadDir, "secrets.json");
  writeFileSync(secretsFile, JSON.stringify(put), { mode: 0o600 });
  chmodSync(secretsFile, 0o600);

  // ---- 7. Deploy ----

  // The gateway binds the web Worker (WebService) and the web Worker binds the gateway's UiApi entrypoint.
  // The first time, neither exists: deploy the gateway without WEB, then the web UI, then the
  // gateway again. After that, the gateway first (the web UI may call what it adds), then the web UI.
  const deploy = async (dir: string, cfgName: string, extra: string[] = []) => {
    say(`  wrangler deploy -c ${cfgName}`);
    await must(["deploy", "-c", cfgName, ...extra], {
      cwd: dir,
      show: !dryRun,
    });
  };
  step(
    dryRun
      ? "Deploy (wrangler deploy --dry-run: built and checked, not uploaded)"
      : "Deploy",
  );
  const secretsArg = ["--secrets-file", secretsFile];
  if (!webSecrets.exists) {
    await deploy(gatewayDir, `wrangler.${suffix}-first.jsonc`, secretsArg);
    await deploy(webDir, webCfgName);
    await deploy(gatewayDir, gatewayCfgName);
  } else {
    await deploy(gatewayDir, gatewayCfgName, secretsArg);
    await deploy(webDir, webCfgName);
  }
  rmSecrets();

  // What the release no longer uses: listed every run until pruned (scripts/selfhost/prune.ts).
  const usedNow = usedBy(template, rn);
  const before = usedBefore(deployed, {
    git,
    templatePath: "apps/gateway/wrangler.production.jsonc",
    rn,
  });
  const d1Names = new Set(
    (
      JSON.parse((await must(["d1", "list", "--json"])).stdout) as {
        name: string;
      }[]
    ).map((d) => d.name),
  );
  const candidates = unused(before, usedNow, deployed?.unused);
  let leftover: Names = {
    d1: candidates.d1.filter((n) => d1Names.has(n)),
    queues: [],
  };
  for (const q of candidates.queues)
    if (await exists(["queues", "info", q])) leftover.queues.push(q);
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
        "object",
        "put",
        recordPath,
        "--remote",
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
    for (const n of leftover.d1) await must(["d1", "delete", n, "-y"]);
    for (const n of leftover.queues) await must(["queues", "delete", n]);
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
        `  Back up what you want first (\`pnpm exec wrangler d1 export ${leftover.d1[0]} --remote --output ${leftover.d1[0]}.sql\` in apps/gateway),`,
      );
    say("  then rerun with --prune to delete them.");
  } else if (flags.prune && named.length === 0)
    say("\n  --prune: nothing this release no longer uses.");
  if (dryRun) {
    const reads = wr.log!.filter((l) => l.effect === "read").length;
    say(
      `\n  wrangler stand-in: ${reads} reads, ${wr.log!.filter((l) => l.effect === "create").length} creates, ${wr.log!.filter((l) => l.effect === "deploy").length} deploys (dry-run). Pretend account: ${relative(root, flags.state)}`,
    );
    const logFile = given(process.env.GITHOST_SELFHOST_LOG);
    if (logFile !== undefined)
      writeFileSync(
        logFile,
        JSON.stringify(
          { log: wr.log!, created, put: Object.keys(put) },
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
