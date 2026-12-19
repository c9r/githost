#!/usr/bin/env node
// `pnpm selfhost`: provision and deploy the split system (config/workers.ts: eight Workers)
// on the operator's Cloudflare account, as one instance under one hostname. The switch's deploy:
// no compatibility with what an instance ran before (no version record, stops, contract check or
// rollback floor). A new prefix is a new instance; `--remove` takes one down whole.
//
//   node scripts/selfhost-system.ts --host githost.ai --prefix gh [--env prod] [--plan]
//          [--config githost.config.jsonc] [--secrets-dir DIR] [--acceptance] [--namespace 3001]
//          [--check-repo OWNER/NAME] [--deploys-repo OWNER/NAME] [--rotate-key RING]... [--keep-live [--keep-images [--new-images KEY,…]] [--account ID --zone-id ID]]
//          [--ref BRANCH|SHA] [--only WORKER] [--branch NAME]
//   node scripts/selfhost-system.ts --resume --host githost.ai --prefix gh [--account ID --zone-id ID]
//   node scripts/selfhost-system.ts --remove --host githost.ai --prefix gh [--confirm gh] [--account ID]
//
// In order:
//   1. the account: the one holding the host's zone, through cf's `githost` profile
//   2. resources, from every Worker's resources.ts in production: D1 (and their migrations), R2,
//      KV, queues (and dead-letter queues), the containers' images (pinned by digest; one
//      the account's registry doesn't hold is built here with Docker and pushed)
//   3. secrets: the key set (config/keys.ts) and the instance's own values, kept in the secrets
//      folder before anything uploads them (githost-system.<env>.env); the sign-in providers from
//      githost-auth.<env>.env, and Stripe's two secrets from the same file when it has them
//      (billing stays off without); R2's S3 credentials, a bucket-scoped API token
//   4. the instance file (scripts/selfhost/instance.ts `workers`): each Worker's name, resources
//      resolved, vars and host (web: the host and www; api: api.<host>; mcp: mcp.<host>, which sends
//      everything to <host>/mcp)
//   5. build the wasm and every Worker, then deploy them, leaves first by the production bindings
//      (config/workers.ts), each with its secrets
//   6. check that every Worker serves this commit, then wait (10 minutes at most) until web and the
//      organizations' Tenants answer on it too (scripts/selfhost/serving.ts)
//   7. with a check repository (--check-repo, or checkRepo in the settings file: a scratch one on the
//      instance; one push goes to it before the upload too), work as an agent until it
//      works: a push to it, MCP's whoami naming this commit, and an MCP write to it, with the
//      deploying checkout's git credential for the host (scripts/selfhost/live-check.ts)
//
// --rotate-key RING takes the next step of a signing key's rotation (scripts/selfhost/rotate-key.ts:
// publish, switch, retire; RING `principal` for auth's seals, or an issuer's name for its service
// claims), one step per run, refusing a step whose wait isn't over. The key set keeps where it stands.
//
// --plan does every read and builds every Worker for the instance (`cf build --mode production`),
// with placeholder ids for what doesn't exist yet, and creates, writes and uploads nothing. An
// image the registry doesn't hold yet gets a placeholder too, and the plan fails, after building,
// if this machine couldn't build it (no Docker, no buildx, uncommitted inputs).
// --keep-live deploys over a live instance without the secrets folder (scripts/selfhost/keep-live.ts):
// each Worker's vars from its live version, its secrets declared and kept where they are, nothing that
// needs a secret made. --keep-images keeps the live Container images, so only Workers change, except
// those --new-images names, which take this commit's from the registry. --account
// and --zone-id name the account and zone, for a token that can't look them up (a container's deploy
// token); the zone's settings are then left unchecked, and what else the token can't read is answered
// from what's live (scripts/selfhost/api-gaps.ts).
// --resume finishes the guard of a deploy whose machine was cut, from what Cloudflare says each Worker
// serves (scripts/selfhost/resume.ts), from a checkout of the commit that was being deployed.
// --remove lists the instance's Workers and resources, and with --confirm <prefix> deletes them
// (scripts/selfhost/remove.ts).
// --ref deploys a branch or commit instead of this checkout's: from a worktree of it, with the same
// flags, by its own script (scripts/selfhost/ref.ts), once it's known to hold the rollback floor
// (config/rollback-floor.ts). --only deploys one Worker (`repo` or `gh-repo`) and leaves the others as
// they are: with --keep-live only, and its every check, rollback and wait scoped to that Worker.
// Every deploy refuses a commit below the floor, and below what any live Worker's commit has applied,
// and one off origin's main (--branch: another branch) that carries a migration main doesn't have as it is.
// Secret values are never printed. Node built-ins and the repository's own modules only.
import { execFileSync } from "node:child_process";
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
import { COMMIT_VAR, WORKERS, type Role } from "../config/workers.ts";
import {
  afterFirst,
  against,
  deployOrder,
  first as upFirst,
  WITHOUT_AGAINST_ENV,
} from "./selfhost/order.ts";
import { buildWasm, lock } from "./build.ts";
import {
  checkPush,
  checkWhoami,
  endCheckFailure,
  checkWrite,
  gitIdentity,
  gitToken,
  untilAllPass,
  watchPushes,
  type Checked,
} from "./selfhost/live-check.ts";
import { buildAndPush, buildProblem } from "./selfhost/build-image.ts";
import {
  authProfile,
  isNotFound,
  jsonOf,
  realCf,
  said,
  type CfResult,
  type Deploy,
  type RunOptions,
} from "./selfhost/cf.ts";
import { loadConfig, validHost, validRepo } from "./selfhost/config.ts";
import { takenHosts, type DnsRecord } from "./selfhost/dns.ts";
import { deployInOrder } from "./selfhost/deploy-in-order.ts";
import {
  CHANGEOVER_MS,
  GUARD_EVERY_MS,
  checkSignedIn,
  checkUser,
  witnessed,
  guardSignIn,
  afterPartial,
  rollBack,
  rolledBackWhy,
  staysWhy,
  wayBack,
  type Before,
  type RolledBack,
} from "./selfhost/token-guard.ts";
import { recordDeploy } from "./selfhost/deploy-record.ts";
import {
  begin,
  endAtExit,
  ENDINGS,
  find,
  heldEnding,
  rolledBackEnding,
  type Ending,
} from "./selfhost/deployment.ts";
import {
  resumePlan,
  standingOf,
  type PastDeployment,
} from "./selfhost/resume.ts";
import {
  builtShape,
  readLive,
  uploadProblems,
  type BuiltConfig,
  type Shape,
} from "./selfhost/drops.ts";
import {
  ORG_TENANTS_SQL,
  orgTenantsOf,
  readServing,
  servingProblems,
  waitForObjects,
} from "./selfhost/serving.ts";
import {
  keptSecrets,
  readLiveVersion,
  type Live,
} from "./selfhost/keep-live.ts";
import {
  consumedQueues,
  startApiGaps,
  tokenListsQueues,
} from "./selfhost/api-gaps.ts";
import { removeInstance, type Removal } from "./selfhost/remove.ts";
import {
  childArgs,
  cantGoBack,
  branchProblem,
  floorProblem,
  gitIn,
  liveFloorProblems,
  parseOnly,
  recordVersion,
  REF_ENV,
  refWorktree,
  resolveRef,
  runHandedOver,
  watchParent,
  type LiveTag,
} from "./selfhost/ref.ts";
import { ROLLBACK_FLOOR } from "../config/rollback-floor.ts";
import { imageTag, registry, root } from "./selfhost/images.ts";
import { INSTANCE_ENV, type Instance } from "./selfhost/instance.ts";
import { takeCheckout } from "./selfhost/one-at-a-time.ts";
import {
  ageOf,
  BACKUP_BUCKET,
  countOf,
  indexKey,
  localBackupProblems,
  recentBackup,
} from "./selfhost/backup-check.ts";
import { verifyExport } from "./backup.ts";
import {
  BROWSER_CHECK,
  SCRIPTED_AGENT,
  browserCheckChange,
  scriptedRefusal,
} from "./selfhost/scripted.ts";
import { zoneNames, zoneOf, type Zone } from "./selfhost/zone.ts";
import {
  defaultSecretsDir,
  envFileName,
  inside,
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
    config: { type: "string", default: join(root, "githost.config.jsonc") },
    "secrets-dir": { type: "string" },
    acceptance: { type: "boolean", default: false },
    namespace: { type: "string", default: "3001" },
    "rotate-key": { type: "string", multiple: true, default: [] },
    remove: { type: "boolean", default: false },
    confirm: { type: "string" },
    backup: { type: "string" },
    "keep-live": { type: "boolean", default: false },
    "keep-images": { type: "boolean", default: false },
    "new-images": { type: "string" },
    account: { type: "string" },
    "zone-id": { type: "string" },
    "check-repo": { type: "string" },
    "deploys-repo": { type: "string" },
    resume: { type: "boolean", default: false },
    ref: { type: "string" },
    only: { type: "string" },
    branch: { type: "string", default: "main" },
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
// --only: one Worker, checked before anything else, so a mistyped one never reaches the account.
const onlyAsked =
  flags.only === undefined
    ? undefined
    : parseOnly(
        flags.only,
        prefix,
        WORKERS.map((w) => w.role),
      );
if (onlyAsked !== undefined && "error" in onlyAsked) fail(onlyAsked.error);
/** The one Worker this deploy changes, or undefined for all of them. */
const only: Role | undefined = onlyAsked?.role;
/** Is `role` one this run deploys? */
const inScope = (role: Role): boolean => only === undefined || role === only;
if (only !== undefined) {
  if (flags.remove) fail("--remove takes the instance down whole: no --only.");
  if (!flags["keep-live"] && !flags.plan && !flags.resume)
    fail(
      "--only deploys one Worker over a live instance, its config from what's live: it goes with --keep-live.",
    );
  const keys = RESOURCES[only]("production").containers.map((c) => c.key);
  const stray = (flags["new-images"] ?? "")
    .split(",")
    .filter((k) => k !== "" && !keys.includes(k));
  if (stray.length > 0)
    fail(
      `--new-images ${stray.join(",")}: not ${prefix}-${only}'s images (${keys.length > 0 ? keys.join(", ") : "it runs none"}), and --only deploys ${prefix}-${only} alone.`,
    );
}
// --ref: the deploy runs from a worktree of that commit, by its own script; this run hands over.
if (flags.ref !== undefined) {
  if (flags.remove)
    fail("--remove takes the instance down whatever it runs: no --ref.");
  await handOver(flags.ref);
}
// Handed over to (--ref): stop with the run that started this one, even one ended by SIGKILL.
watchParent();

// --remove: the instance down whole (scripts/selfhost/remove.ts). It needs no secrets or settings,
// only the account, which it finds as a deploy does: named with --account (a token that may not
// list zones), or through the host's zone. Everything it removes is the account's, none the zone's.
if (flags.remove) {
  const remove = flags.confirm === prefix;
  if (flags.confirm !== undefined && !remove)
    fail(
      `--confirm names the prefix being removed: --confirm ${prefix}. It was ${flags.confirm}.`,
    );
  const cf = realCf();
  const removeAccount = async (): Promise<string> => {
    if (flags.account !== undefined) {
      if (!/^[0-9a-f]{32}$/.test(flags.account))
        fail(`--account ${flags.account}: an account id is 32 hex digits.`);
      return flags.account;
    }
    const zone = await zoneOf(host, (name) =>
      cf
        .run(["zones", "list", "--name", name])
        .then((r) =>
          r.code === 0
            ? jsonOf<Zone[]>(r, "cf zones list")
            : fail(`cf zones list failed:\n${said(r)}`),
        ),
    );
    return (
      zone?.account.id ??
      fail(
        `cf's profile (${authProfile()}) reaches no zone that holds ${host}, so it can't tell which account to remove ${prefix} from. Name it: --account <id>`,
      )
    );
  };
  cf.setAccount(await removeAccount());
  step(
    remove
      ? `Removing the instance with prefix ${prefix}`
      : `What the instance with prefix ${prefix} has`,
  );
  // Two Workers bound to each other can't be deleted, either one first ([10142]). The delete's force flag says it
  // deletes despite bindings; as well as that, a Worker with an edge against the order goes up again without it
  // first (scripts/selfhost/order.ts), built from the instance file the last deploy from this checkout wrote.
  if (remove)
    for (const { role, to } of against()) {
      const name = `${prefix}-${role}`;
      const target = `${prefix}-${to}`;
      const [here, there] = await Promise.all([
        readLive((a) => cf.run(a), name).catch(() => undefined),
        readLive((a) => cf.run(a), target).catch(() => undefined),
      ]);
      if (here === undefined || there === undefined) continue;
      const file = join(
        root,
        ".cloudflare/selfhost-system",
        host,
        "instance.json",
      );
      if (!existsSync(file)) {
        say(
          `  !! ${name} binds ${target}, which binds it, and this checkout has no instance file from a deploy of ${host} to rebuild ${name} without that binding: relying on the delete's force flag`,
        );
        continue;
      }
      const dir = join(root, WORKERS.find((w) => w.role === role)!.dir);
      const built = await cf.run(["build", "--mode", "production"], {
        cwd: dir,
        env: { [INSTANCE_ENV]: file, [WITHOUT_AGAINST_ENV]: "1" },
      });
      const up =
        built.code === 0
          ? await cf.deploy({
              dir,
              worker: name,
              instance: file,
              prebuilt: true,
            })
          : built;
      say(
        up.code === 0
          ? `  ${name}: up again without its binding to ${target}, so either can be deleted`
          : `  !! ${name} couldn't go up again without its binding to ${target}: relying on the delete's force flag\n     ${said(up).split("\n")[0] ?? ""}`,
      );
    }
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
  if (removal.unread.length > 0)
    say(
      `  !! unread, so neither listed nor removed: ${removal.unread.join("; ")}\n  !! delete ${prefix}'s of them with a profile that can read them`,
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
const cfg = loadConfig(flags.config);
/** The scratch repository the deploy pushes to, to know agents can work (--check-repo, or the setting). */
const checkRepo = flags["check-repo"] ?? cfg.checkRepo;
const UNCHECKED =
  'nothing checked that a push works: name a scratch repository the deploying agent can push to, as checkRepo in githost.config.jsonc or with --check-repo (docs/selfhost/deploy.md, "Pushes, checked")';
if (checkRepo !== undefined) {
  if (!validRepo(checkRepo))
    fail(
      `the check repository is OWNER/NAME, not ${JSON.stringify(checkRepo)}.`,
    );
  // Before anything is uploaded: found out at the end, the deploy would be live and unchecked.
  if (!plan && gitToken(host) === undefined)
    fail(
      `git has no credential for https://${host}, so the deploy couldn't push to ${checkRepo} to check itself. Give git the deploying agent's, or leave the check repository out.`,
    );
}
/** The repository whose deployments show this deploy (--deploys-repo, or the setting). */
const deploysRepo = flags["deploys-repo"] ?? cfg.deploysRepo;
if (deploysRepo !== undefined && !validRepo(deploysRepo))
  fail(
    `the deploys repository is OWNER/NAME, not ${JSON.stringify(deploysRepo)}.`,
  );
/** How the deploy would end if it stopped now, for its deployment: moved along as it goes. */
let ending: Ending = ENDINGS.untouched;
const nsBase = Number(flags.namespace);
if (!Number.isInteger(nsBase) || nsBase < 1)
  fail("--namespace: a positive whole number.");

/** githost's resource names are `githost-<x>`; this instance's are `<prefix>-<x>`. */
const rn = (name: string): string =>
  name.startsWith("githost-") ? `${prefix}-${name.slice(8)}` : name;
/** A bucket's name here: the account's own (the backups') as it is, the instance's under its prefix. */
const bucketName = (b: { name: string; account?: true | undefined }): string =>
  b.account === true ? b.name : rn(b.name);
const workerName = (role: Role) => `${prefix}-${role}`;
/** This checkout's commit, as each uploaded version's tag carries it. */
function headCommit(): string {
  const at = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return `${at(["rev-parse", "--short=12", "HEAD"])}${at(["status", "--porcelain"]) !== "" ? "-dirty" : ""}`;
}
const HOSTS: Partial<Record<Role, string>> = {
  web: host,
  api: `api.${host}`,
  mcp: `mcp.${host}`,
};

const secretsDir = resolve(flags["secrets-dir"] ?? defaultSecretsDir());
if (inside(secretsDir, root))
  fail(`--secrets-dir ${secretsDir} is inside the checkout.`);
const keptFile = join(secretsDir, envFileName("system", env));
const authFile = join(secretsDir, envFileName("auth", env));

const busy = takeCheckout(
  join(root, ".cloudflare", "selfhost-system.lock"),
  `the ${plan ? "plan" : "deploy"} of ${host}`,
);
if (busy !== null)
  fail(
    `this checkout is busy with ${busy}. Two runs would mix their builds: wait for it, or use another checkout.`,
  );

const keepLive = flags["keep-live"];
if (flags["keep-images"] && !keepLive)
  fail("--keep-images goes with --keep-live.");
if (keepLive && flags["rotate-key"].length > 0)
  fail(
    "--rotate-key makes keys, and --keep-live keeps the live ones: rotate from the secrets folder.",
  );
// Read before anything is created: an instance with no way to sign in can't be claimed. A deploy
// that keeps what's live keeps its providers too, from their vars and secrets there.
const creds = keepLive ? { on: [] } : providerCredentials(authFile);
if ("error" in creds) fail(creds.error);
if (!keepLive && creds.on.length === 0)
  fail(
    `no sign-in provider: put one's client id and secret in ${authFile} (GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, say; docs/selfhost/signin.md), then rerun.`,
  );
// Stripe's secrets ride in the same file: auth declares them, and a half pair is refused here, before
// anything is made, rather than deployed as billing that can never turn on.
const stripe = keepLive ? { values: {} } : stripeCredentials(authFile);
if ("error" in stripe) fail(stripe.error);
/** The providers' settings that aren't credentials, as auth's vars (githost.config.jsonc, `signin`). */
const signinVars: Record<string, string> = {};
if (cfg.signin?.github?.url !== undefined)
  signinVars.AUTH_GITHUB_URL = cfg.signin.github.url;
if (creds.on.some((c) => c.keys.id === "oidc")) {
  const { issuer = "", name = "" } = cfg.signin?.oidc ?? {};
  if (issuer === "")
    fail(
      `OIDC sign-in needs its issuer: "signin": { "oidc": { "issuer": "https://…", "name": "…" } } in ${flags.config}.`,
    );
  signinVars.AUTH_OIDC_ISSUER = issuer;
  signinVars.AUTH_OIDC_NAME = name;
}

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
// --account: a token that may not list zones (a container's deploy token) names its account, and
// the zone goes unread.
const zone: Zone | undefined =
  flags.account !== undefined
    ? undefined
    : ((await zoneOf(host, (name) =>
        mustJson<Zone[]>(["zones", "list", "--name", name]),
      )) ??
      fail(
        `cf's profile (${authProfile()}) reaches no zone that holds ${host}. Add the domain to your Cloudflare account, or sign the profile in to the account that has it: cf auth create ${authProfile()}`,
      ));
const zoneName = zone?.name ?? host;
const accountId = zone?.account.id ?? flags.account ?? fail("no account");
if (!/^[0-9a-f]{32}$/.test(accountId))
  fail(`--account ${accountId}: an account id is 32 hex digits.`);
if (cfg.accountId !== undefined && cfg.accountId !== accountId)
  fail(
    `${relative(root, flags.config)} names another account than the one holding ${zoneName}.`,
  );
cf.setAccount(accountId);
/** GITHOST_GUARD_WITNESS, a second account's token, or undefined when it isn't set. */
function witnessEnv(): string | undefined {
  const t = process.env["GITHOST_GUARD_WITNESS"];
  return t === undefined || t === "" ? undefined : t;
}
// The guard's witness, a second account's token (token-guard.ts witnessed): set once it has signed in.
let witnessToken: string | undefined;
if (flags.resume) {
  witnessToken = witnessEnv();
  await resume();
  process.exit(0);
}
say(
  `  ${zone !== undefined ? `the account holding ${zoneName}` : `account ${accountId} (--account; its zones unread)`}; instance ${host}, prefix ${prefix}${plan ? " (plan: nothing is created or uploaded)" : ""}`,
);

// Scripted clients (scripts/selfhost/scripted.ts): the zone's Browser Integrity Check refuses some of
// them before githost sees the request, so it's turned off, every deploy, so nothing undoes it.
if (zone === undefined)
  say(
    `  ${host}'s zone: unread (--account), so its Browser Integrity Check isn't checked; a deploy with the zone's access turns it off`,
  );
else {
  const setting = await mustJson<{ value?: unknown }>([
    "zones",
    "settings",
    "get",
    BROWSER_CHECK,
    "--zone",
    zone.id,
  ]);
  const change = browserCheckChange(setting.value);
  if (change === null) say(`  ${zoneName}'s Browser Integrity Check: off`);
  else if (plan)
    say(
      `  would turn off ${zoneName}'s Browser Integrity Check (it refuses scripted clients)`,
    );
  else {
    await must([
      "zones",
      "settings",
      "edit",
      BROWSER_CHECK,
      "--zone",
      zone.id,
      "--body",
      JSON.stringify({ value: change }),
    ]);
    say(
      `  turned off ${zoneName}'s Browser Integrity Check (it refused scripted clients)`,
    );
  }
}

// --keep-live: what each Worker serves now, read before anything is made, so a Worker that isn't live
// stops the deploy here (scripts/selfhost/keep-live.ts).
const liveNow = new Map<Role, Live>();
if (keepLive) {
  step("What's live (--keep-live)");
  const notLive: string[] = [];
  for (const w of WORKERS) {
    const live = await readLiveVersion(run, workerName(w.role));
    if (typeof live === "string") {
      // --only: another Worker's state is its own deploy's business; it only lends its vars here.
      if (inScope(w.role)) notLive.push(live);
      else say(`  ${live} (not --only's Worker: left as it is)`);
    } else {
      liveNow.set(w.role, live);
      say(
        `  ${live.worker}: ${Object.keys(live.vars).length} vars, ${live.secrets.size} secrets kept${Object.keys(live.images).length > 0 ? `, images ${Object.keys(live.images).join(", ")}` : ""}`,
      );
    }
  }
  if (notLive.length > 0)
    fail(
      `--keep-live deploys over a live instance, wholly on one version, and:\n  ${notLive.join("\n  ")}`,
    );
}

/** Workers a rollback leaves on this deploy, each with the migrations that keep it there (ref.ts cantGoBack). */
let stays: ReadonlyMap<string, readonly string[]> = new Map();
/** Each Worker's folder, whose migrations are its own. */
const folders = new Map(
  WORKERS.map((w) => [
    workerName(w.role),
    relative(root, resolve(root, w.dir)),
  ]),
);

// The rollback floor (config/rollback-floor.ts, scripts/selfhost/ref.ts): this commit must contain the
// declared floor, and every destructive migration a live Worker's commit has applied. Going below
// either runs code on tables it doesn't know.
step("The rollback floor");
{
  const git = gitIn(root);
  const here = git(["rev-parse", "HEAD"]).out;
  const below = floorProblem(git, here, ROLLBACK_FLOOR);
  if (below !== undefined) fail(below);
  const off = branchProblem(git, here, flags.branch);
  if (off !== undefined) fail(`nothing was uploaded: ${off}`);
  const tags: LiveTag[] = [];
  for (const w of WORKERS) {
    const name = workerName(w.role);
    try {
      const s = await readServing(run, name);
      for (const v of s.versions)
        if (v.percentage > 0) tags.push({ worker: name, tag: v.tag });
    } catch {
      // Not there yet: nothing of it is live to go below.
    }
  }
  const problems = liveFloorProblems(
    git,
    here,
    tags,
    (l) => say(`  ${l}`),
    ROLLBACK_FLOOR.readable,
  );
  if (problems.length > 0)
    fail(
      `nothing was uploaded: this commit is below what's live.\n  ${problems.join("\n  ")}\nDeploy a commit that has them (land the change that carries them on main, or base the branch on what's live). Only if earlier code reads such a migration's tables as before, list it in config/rollback-floor.ts's readable, saying why.`,
    );
  say(
    `  ${here.slice(0, 12)} holds ${ROLLBACK_FLOOR.commit.slice(0, 12)} and every one-way migration of the ${new Set(tags.map((t) => t.tag)).size} live commit(s)`,
  );
  stays = cantGoBack(
    git,
    here,
    tags.filter((t) => only === undefined || workerName(only) === t.worker),
    folders,
    ROLLBACK_FLOOR.readable,
  );
  for (const [worker, migrations] of stays)
    say(
      `  !! ${worker} can't go back once it's uploaded: ${staysWhy(migrations)}`,
    );
  if (stays.size > 0)
    say(
      "  !! if sign-in breaks, only the other Workers go back by themselves: have whoever can fix it forward at hand",
    );
}

// --keep-live --account: a token that can't read zones can't list queues or a zone's routes either,
// which cf deploy reads. A stand-in on loopback answers those from what's live (scripts/selfhost/api-gaps.ts).
const gaps =
  keepLive && zone === undefined
    ? await (async () => {
        const zoneId = flags["zone-id"];
        if (zoneId === undefined || !/^[0-9a-f]{32}$/.test(zoneId))
          fail(
            "--keep-live --account needs --zone-id <id>: the zone of the instance's routes, which the token can't look up.",
          );
        const consumed = await consumedQueues(
          accountId,
          WORKERS.map((w) => workerName(w.role)),
        );
        const name = zoneNames(host).at(-1) ?? host;
        // A token given the queues since needs no stand-in for them: they're listed and made as
        // with an account login.
        const listsQueues = await tokenListsQueues(accountId);
        const api = await startApiGaps({
          accountId,
          queues: listsQueues ? undefined : consumed,
          zone: { id: zoneId, name },
        });
        process.env.CLOUDFLARE_API_BASE_URL = api.base;
        process.on("exit", () => void api.close());
        say(
          `  the token's gaps (${listsQueues ? "" : "queues, "}the zone ${name} and its routes) answered to cf from a stand-in on loopback`,
        );
        return { ...api, consumed, listsQueues };
      })()
    : undefined;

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
if (first && keepLive)
  fail(
    `--keep-live: ${host} has no database ${anyD1}, so there's nothing live to keep.`,
  );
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
  } else if (!inScope(d.role))
    say(`  ${d.name} (${d.role}): missing, left for its own Worker's deploy`);
  else {
    const r = await create(`D1 ${d.name}`, ["d1", "create", "--name", d.name]);
    d1Ids[d.name] =
      r === undefined
        ? "00000000-0000-0000-0000-000000000000"
        : jsonOf<{ uuid: string }>(r, "cf d1 create").uuid;
  }
}

step("R2 buckets");
const buckets = [
  ...new Set(
    WORKERS.filter((w) => inScope(w.role)).flatMap((w) =>
      prod[w.role].r2.map(bucketName),
    ),
  ),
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
    // A clone's pack in parts (crates/engine flight.rs, program clone-via-r2.md), deleted once its
    // followers are done, at most about 20 minutes on; a flight its engine's restart cut is never
    // deleted, so this takes it. A part past one request's body is a multipart upload: one a crash
    // left incomplete goes after a day too, not R2's seven (EngineDomain's owner aborts it at the
    // token's deadline first, src/uploads.ts).
    {
      ...expire("expire-flights", "flights/", 1 * day),
      abortMultipartUploadsTransition: {
        condition: { type: "Age", maxAge: 1 * day },
      },
    },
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
  if (
    !rules.some(
      (r) =>
        r.abortMultipartUploadsTransition !== undefined &&
        r.conditions.prefix === "",
    )
  )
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
      if (inScope(w.role)) say(`  ${name}: exists`);
      continue;
    }
    if (!inScope(w.role)) continue;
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
for (const w of WORKERS.filter((x) => inScope(x.role))) {
  const q = prod[w.role].queues;
  for (const p of q.producers) queueNames.add(rn(p.queue));
  for (const c of q.consumers) {
    queueNames.add(rn(c.queue));
    if (c.deadLetterQueue !== undefined) queueNames.add(rn(c.deadLetterQueue));
  }
}
const haveQueues = new Set<string>();
/** With the token's gaps stood in for, what's known comes from the live Workers, and none is made. */
const queuesUnseen = gaps !== undefined && !gaps.listsQueues;
if (gaps !== undefined && !gaps.listsQueues) {
  for (const live of liveNow.values())
    for (const q of live.queues) haveQueues.add(q);
  for (const q of gaps.consumed.keys()) haveQueues.add(q);
  say(
    `  counted from the live Workers: those they send to and consume (the token can't list queues)`,
  );
} else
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
const unseen: string[] = [];
for (const q of [...queueNames].sort())
  if (haveQueues.has(q)) queuesExisting++;
  else if (queuesUnseen) unseen.push(q);
  else await create(`queue ${q}`, ["queues", "create", "--queue-name", q]);
// No live Worker sends to or consumes these, and the token can't list or make queues: a Worker that
// binds one would be refused partway through the deploy, so stop before anything is uploaded.
if (unseen.length > 0)
  fail(
    `this commit binds queues no live Worker uses, and the token can't list or create queues: ${unseen.join(", ")}. Deploy from the secrets folder with an account login, or add GET and POST /accounts/<id>/queues to the token.`,
  );
say(`  ${queueNames.size} queues; ${queuesExisting} existed`);

step(
  `Container images (pinned by digest${flags["keep-images"] ? "; the live ones, --keep-images" : ""})`,
);
const REG = "registry.cloudflare.com";
const images: Record<string, string> = {};
/** What would stop the deploy this plan stands for, said once the plan has built everything. */
const planStops: string[] = [];
// --keep-images: each image a Worker runs live stays as it is, so only Workers change; an image no
// Worker runs yet (a Container this commit adds) comes from the registry as built by CI, never here.
const keepImages = flags["keep-images"];
/** --new-images a,b: with --keep-images, these keys take this commit's image from the registry. */
const newImages = new Set(
  (flags["new-images"] ?? "").split(",").filter((k) => k !== ""),
);
if (newImages.size > 0 && !keepImages)
  fail("--new-images names the images --keep-images doesn't keep.");
{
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
    ...(plan || keepImages ? [] : ["--permissions", "push"]),
  ]);
  const reg = registry(`https://${REG}`, {
    auth: { basic: `${regCreds.username ?? "v1"}:${regCreds.password}` },
  });
  for (const w of WORKERS)
    for (const c of prod[w.role].containers) {
      const live = liveNow.get(w.role)?.images[c.key];
      // --only: another Worker's images are what it runs; its instance entry keeps them.
      if (!inScope(w.role)) {
        if (live !== undefined) images[c.key] = live;
        continue;
      }
      if (keepImages && live !== undefined && !newImages.has(c.key)) {
        images[c.key] = live;
        say(`  ${c.key}: kept, @${live.split("@")[1]?.slice(0, 19) ?? live}…`);
        continue;
      }
      const dockerfile = relative(root, resolve(roleDir(w.role), c.dockerfile));
      const tag = imageTag(dockerfile, root, c.target);
      const repo = `${accountId}/githost-${c.key}`;
      let m = await reg.manifest(repo, tag);
      if (m === null && keepImages)
        fail(
          `--keep-images: ${workerName(w.role)} runs no ${c.key} image live, and the registry has no ${repo}:${tag} (CI's images.yml builds it on main). Deploy without --keep-images from a machine with Docker, or once CI has pushed it.`,
        );
      if (m === null && plan) {
        images[c.key] = `${REG}/${repo}@sha256:${"0".repeat(64)}`;
        say(
          `  ${c.key} ${tag}: not in the registry: a deploy builds it here with Docker and pushes it`,
        );
        const problem = buildProblem(dockerfile);
        if (problem !== null) planStops.push(`${c.key}'s image: ${problem}`);
        continue;
      }
      if (m === null) {
        say(
          `  ${c.key} ${tag}: not in the registry; building it (linux/amd64; the first build takes a while)`,
        );
        const problem = buildAndPush({
          dockerfile,
          target: c.target,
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
  // A new image restarts its Containers, the engine's emptying its cache: said, so it's no surprise.
  for (const w of WORKERS.filter((x) => inScope(x.role)))
    for (const c of prod[w.role].containers) {
      const was = liveNow.get(w.role)?.images[c.key];
      if (was !== undefined && was !== images[c.key])
        say(
          `  !! ${c.key}: a new image (live: @${was.split("@")[1]?.slice(0, 19) ?? was}…); its Containers restart on it`,
        );
    }
}

// ---- 3. Secrets ----

step("Secrets");
// The key set (undefined with --keep-live: the live Workers keep theirs) and this instance's own
// values, from the secrets folder; keepAll writes them back there.
const packs = prod.engine.r2.find((b) => b.binding === "packs");
const packsBucket = packs !== undefined ? rn(packs.name) : undefined;
let keys: RotatingKeySet | undefined;
const own: Record<string, string> = {};
let keepAll = (): void => {};
if (keepLive)
  say(
    "  kept where they are: each Worker's secrets are declared again and not given, so Cloudflare keeps their values; the public halves come from its live vars",
  );
else {
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  chmodSync(secretsDir, 0o700);
  const kept = readEnvFile(keptFile);
  if (kept.HOST !== undefined && kept.HOST !== host)
    fail(`${keptFile} is ${kept.HOST}'s, not ${host}'s.`);
  // Made once and kept: a rerun reuses every key, since a new one breaks what the old one made (a
  // new VAPID pair unsubscribes every device, a new DATA_KEYS can't open stored secrets). A key the
  // kept set predates (one makeKeys added later) is made now and kept from here on.
  const fresh = makeKeys(host);
  const keptKeys =
    kept.KEYSET !== undefined ? (JSON.parse(kept.KEYSET) as KeySet) : undefined;
  keys =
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
      fail(
        `--rotate-key ${ring}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  const added =
    keptKeys === undefined
      ? []
      : Object.keys(fresh.shared).filter((k) => !(k in keptKeys.shared));
  if (added.length > 0)
    say(`  keys made now, kept from here on: ${added.join(", ")}`);
  Object.assign(own, {
    ADMIN_CLAIM: kept.ADMIN_CLAIM ?? randomBytes(24).toString("base64url"),
    ...(flags.acceptance
      ? {
          ACCEPTANCE_TOKEN:
            kept.ACCEPTANCE_TOKEN ?? randomBytes(32).toString("hex"),
        }
      : {}),
  });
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
  keepAll = (): void => {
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
}

/** A secret's value for `role`, or undefined when this instance has none (left undeclared). */
const secretFor = (role: Role, name: string): string | undefined =>
  (keys !== undefined ? keyFor(keys, role, name) : undefined) ?? own[name];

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
  VerifyLimiter: 5,
  NowLimiter: 6,
  PageLimiter: 7,
};
/** What a deploy would leave a Worker without, or pointing at this machine; all said at once. */
const allProblems: string[] = [];
/** A key set only to tell which vars are keys' public halves; its values go nowhere. */
const keyNames: KeySet = makeKeys();
const declaredByRole = new Map<Role, string[]>();
for (const w of WORKERS) {
  const r = prod[w.role];
  // --only: the other Workers' entries are written as well as what's live allows, and only this
  // one's gaps stop the deploy, since only it uploads.
  const problems = inScope(w.role) ? allProblems : [];
  const secrets: Record<string, string> = {};
  for (const s of r.secrets) {
    const v = secretFor(w.role, s);
    if (v !== undefined && v !== "") secrets[s] = v;
  }
  secretsByRole.set(w.role, secrets);
  // What it declares: what's given, or with --keep-live, what it has live and keeps.
  const live = liveNow.get(w.role);
  const declared =
    live !== undefined ? keptSecrets(r.secrets, live) : Object.keys(secrets);
  declaredByRole.set(w.role, declared);
  const vars: Record<string, string> = {};
  for (const name of Object.keys(r.vars)) {
    // The config derives these from the instance's hosts (config/worker-config.ts).
    if (name === "MCP_ORIGIN" || name === "OWN_HOSTS") continue;
    const k = keys !== undefined ? keyFor(keys, w.role, name) : undefined;
    const kept = live?.vars[name];
    // The instance's config says what it means for the names it lists, over what's live: that's how
    // an operator changes one (CLAUDE_LOGIN_ACCOUNT turned on, or blanked to turn it off again).
    const configured = cfg.vars?.[name];
    if (configured !== undefined) vars[name] = configured;
    else if (kept !== undefined) vars[name] = kept;
    else if (k !== undefined) vars[name] = k;
    else if (
      live !== undefined &&
      keyFor(keyNames, w.role, name) !== undefined
    ) {
      // A key's public half is the same on every Worker that declares it (one ring, config/keys.ts),
      // so one Worker newly declaring it takes it from another that has it live: the engine's
      // CLAUDE_PUBLIC_KEYS, say, which auth has held since the ring was made.
      const elsewhere = [...liveNow.values()]
        .map((l) => l.vars[name])
        .find((v) => v !== undefined);
      if (elsewhere !== undefined) vars[name] = elsewhere;
      else
        problems.push(
          `${workerName(w.role)}: ${name}, a key's public half, isn't live, so --keep-live can't keep it: deploy from the secrets folder`,
        );
    } else if (name === "PUBLIC_ORIGIN") vars[name] = `https://${host}`;
    else if (name === "RUNNER_GATEWAY") vars[name] = `https://${host}`;
    else if (name === "VAPID_SUBJECT") vars[name] = `https://${host}`;
    else if (name === "R2_S3_ENDPOINT")
      vars[name] = `https://${accountId}.r2.cloudflarestorage.com`;
    else if (name === "R2_BUCKET" && packsBucket !== undefined)
      vars[name] = packsBucket;
    else if (signinVars[name] !== undefined) vars[name] = signinVars[name]!;
  }
  // A missing value would otherwise deploy and fail only when a request needs it.
  for (const p of secretProblems(r, new Set(declared)))
    problems.push(
      `${workerName(w.role)}: ${p}${live !== undefined ? " (not live, so --keep-live can't keep it: deploy from the secrets folder)" : ""}`,
    );
  for (const [name, declared] of Object.entries(r.vars)) {
    if (name === "MCP_ORIGIN" || name === "OWN_HOSTS") continue;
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
    r2: r.r2.map((b) => ({ ...b, name: bucketName(b) })),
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
      const namespaceId = String(nsBase + off);
      // A limiter moved to another namespace starts its counts again, or shares another instance's.
      const was = live?.limiters[l.binding];
      if (was !== undefined && was !== namespaceId)
        problems.push(
          `${workerName(w.role)}: ${l.binding} counts in namespace ${was} live, not ${namespaceId}: --namespace ${Number(was) - off}`,
        );
      return { ...l, namespaceId };
    }),
    // Only the secrets this instance gives or keeps: cf refuses one declared and neither had nor given.
    secrets: declared,
  };
  workers[w.role] = {
    name: workerName(w.role),
    resources,
    vars,
    ...(HOSTS[w.role] !== undefined ? { host: HOSTS[w.role] } : {}),
  };
}
if (allProblems.length > 0)
  fail(`this deploy would be missing:\n  ${allProblems.join("\n  ")}`);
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
  const names = declaredByRole.get(w.role) ?? [];
  say(
    `  ${workerName(w.role)}${HOSTS[w.role] !== undefined ? ` (${HOSTS[w.role]}${w.www === true ? `, www.${HOSTS[w.role]}` : ""})` : ""}: secrets ${names.length > 0 ? names.join(", ") : "none"}${keepLive ? " (kept)" : ""}`,
  );
}

const everyWorker = deployOrder();
const order = everyWorker.filter(inScope);
say(
  only === undefined
    ? `  order: ${order.map(workerName).join(" → ")}`
    : `  --only ${workerName(only)}: the other ${everyWorker.length - 1} Workers stay as they are`,
);

// ---- 5. Migrations and deploy ----

// Every Worker is built before anything is uploaded, so one that doesn't build leaves the instance
// as it was.
step(
  only === undefined
    ? "Build every Worker for the instance"
    : `Build ${workerName(only)} for the instance (--only)`,
);
// Each version carries the commit it's from (its tag, and COMMIT_VAR, which a secret's change keeps),
// so what serves afterwards can be checked against it. Taken before the build, which bakes in the var.
const commit = headCommit();
/** --ref's name for the commit, handed over by the run that made this worktree. */
const fromRef = process.env[REF_ENV];
/** What the instance's deploy record calls this deploy: the commit, and --only's Worker and --ref's name. */
const recorded = recordVersion(commit, only, fromRef);
/** The same, in words, after a rollback's why. */
const asked =
  only === undefined && fromRef === undefined
    ? ""
    : ` (${[fromRef !== undefined ? `from ${fromRef}` : "", only !== undefined ? `--only ${workerName(only)}` : ""].filter((x) => x !== "").join(", ")})`;
if (fromRef !== undefined || only !== undefined)
  say(`  deploying ${commit}${asked}`);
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
    env: { [INSTANCE_ENV]: instanceFile, [COMMIT_VAR]: commit },
  });
  if (r.code !== 0) fail(`cf build (${role}) failed:\n${said(r)}`);
  say(`  ${workerName(role)}: built`);
}

// Cloudflare checks each upload against what's live at that moment, and a refusal partway leaves the
// instance on two releases. So walk the uploads first, from what's live (scripts/selfhost/drops.ts).
step("Each upload against what's live");
const liveShapes = new Map<string, Shape>();
const plannedShapes = new Map<string, Shape>();
// Every Worker's live side, --only or not: what the others bind is what an upload is checked against.
for (const role of everyWorker) {
  const name = workerName(role);
  let now: Shape | undefined;
  try {
    now = await readLive(run, name);
  } catch (e) {
    fail(`couldn't read what ${name} serves: ${(e as Error).message}`);
  }
  if (now !== undefined) liveShapes.set(name, now);
  if (!inScope(role)) continue;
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
  everyWorker.map(workerName),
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
    `  every upload goes through: ${liveShapes.size} of ${everyWorker.length} Workers live, no Durable Object class dropped while bound`,
  );
step("A recent backup");
// A deploy's way back is a whole, verified backup no more than a day old, on any commit; without one
// it goes on and warns, here and at the end
// (scripts/selfhost/backup-check.ts). The way back is to redeploy the commit the backup was taken on
// and restore it. It's either a local one (`--backup <dir>`, what `pnpm backup backup <dir>` writes,
// checked file by file here) or one listed in `githost-backups/<host>/index.json`. Only an instance
// with no Worker live yet has nothing to lose.
let noBackup: string | undefined;
let backupNote: string | undefined;
if (liveShapes.size === 0)
  say(`  no Worker of ${host} is live yet: nothing to back up`);
else {
  const now = Date.now();
  let missing: string | undefined;
  const local = flags.backup;
  if (local !== undefined) {
    const dir = resolve(local);
    let summary: unknown;
    try {
      summary = JSON.parse(readFileSync(join(dir, "backup.json"), "utf8"));
    } catch {
      summary = undefined;
    }
    const problems =
      summary === undefined
        ? [`there's no backup.json in ${dir}`]
        : localBackupProblems(summary, host, now);
    if (problems.length === 0) {
      const sum = summary as { at: string; done: string[]; version?: string };
      const broken: string[] = [];
      for (const name of sum.done)
        for (const p of await verifyExport(join(dir, ...name.split("/"))))
          broken.push(`${name}: ${p}`);
      problems.push(...broken);
      if (broken.length === 0) {
        const failed = (summary as { failed: unknown[] }).failed.length;
        backupNote = `${dir}, taken ${ageOf({ at: sum.at }, now)} ago (${sum.at})${sum.version !== undefined ? ` on ${sum.version}` : ", on a version it doesn't record"}, ${countOf({ repositories: sum.done.length, failed })}, verified now`;
        say(`  the way back: ${backupNote}`);
        if (failed > 0)
          say(
            `  !! ${failed} failed in it, named in ${join(dir, "backup.json")}: they have no way back from this backup`,
          );
      }
    }
    if (problems.length > 0)
      missing = `the backup in ${dir} won't do: ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? ` (and ${problems.length - 5} more)` : ""}`;
  } else {
    const r = await run([
      "r2",
      "objects",
      "get",
      indexKey(host),
      "--bucket-name",
      BACKUP_BUCKET,
    ]);
    let index: unknown;
    try {
      index = r.code === 0 ? JSON.parse(r.stdout) : undefined;
    } catch {
      index = undefined;
    }
    const backup = recentBackup(index, now);
    if (backup !== undefined) {
      backupNote = `${BACKUP_BUCKET}/${host}/${backup.dir}, taken ${ageOf(backup, now)} ago (${backup.at}) on ${backup.sha}, ${countOf(backup)}`;
      say(`  the way back: ${backupNote}`);
      if (backup.failed > 0)
        say(
          `  !! ${backup.failed} failed in it, named in ${BACKUP_BUCKET}/${host}/${backup.dir}/backup.json: they have no way back from this backup`,
        );
    } else
      missing = `no backup named (--backup <dir>), and no verified one from the last 24 hours in ${BACKUP_BUCKET}/${indexKey(host)}`;
  }
  if (missing !== undefined) {
    noBackup = missing;
    say(
      `  !! WARNING: no recent verified backup: ${missing}.\n  !! A bad deploy would have no way back. To take one, with an administrator's token:\n    GITHOST_URL=https://${host} GITHOST_TOKEN=<admin token> pnpm backup backup ./backups`,
    );
  }
}

if (plan) {
  if (planStops.length > 0)
    fail(
      `nothing was created or uploaded, but the deploy would stop:\n  ${planStops.join("\n  ")}`,
    );
  step("Plan complete");
  say("  nothing was created or uploaded");
  process.exit(0);
}

await showDeployment(false);

step("D1 migrations");
for (const d of d1s) {
  if (!inScope(d.role)) continue;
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

// With a check repository, one push before anything is uploaded, so a push that fails afterwards can be
// told from one that never worked; then pushes through the changeover (scripts/selfhost/live-check.ts):
// the end check below says whether any failed while the Workers and objects stood on two versions.
const pushBefore =
  checkRepo !== undefined
    ? await checkPush(
        host,
        checkRepo,
        `before ${commit} ${new Date().toISOString()}`,
        gitIdentity(root),
      )
    : undefined;
if (pushBefore !== undefined)
  say(
    pushBefore.ok
      ? `  a push works before the upload: ${pushBefore.detail}`
      : `  !! a push already fails, before anything is uploaded: ${pushBefore.detail}`,
  );
const pushWatch =
  checkRepo !== undefined
    ? watchPushes(host, checkRepo, gitIdentity(root), 10_000)
    : undefined;

// The way back if sign-in stops working (scripts/selfhost/token-guard.ts): each Worker's version
// now, read before anything is uploaded, and the deploying agent's token to ask with. A Worker on
// two versions at once has no one version to go back to, and is left as it is.
// The token has to work before the upload: one already refused (an account suspended, a token revoked) would
// read as the deploy breaking sign-in, and roll back a deploy that broke nothing.
const tokenFound = cf.dryRun ? undefined : gitToken(host);
const tokenBefore =
  tokenFound === undefined
    ? undefined
    : await guardSignIn(
        { probe: () => checkSignedIn(host, tokenFound), say },
        { forMs: 0, everyMs: GUARD_EVERY_MS },
      );
const guardToken = tokenBefore === undefined ? tokenFound : undefined;
// A second account's token, to tell the deploying account's own trouble from everyone's (token-guard.ts
// witnessed). It has to sign in before the upload too, or it's left out.
const witnessFound = witnessEnv();
const witnessBefore =
  guardToken === undefined || witnessFound === undefined
    ? undefined
    : await guardSignIn(
        { probe: () => checkSignedIn(host, witnessFound), say },
        { forMs: 0, everyMs: GUARD_EVERY_MS },
      );
witnessToken =
  witnessBefore === undefined && guardToken !== undefined
    ? witnessFound
    : undefined;
if (guardToken !== undefined) {
  // Whose sign-in guards it, and whose witnesses it: the deploying agent checks these are the accounts it meant.
  const [as, by] = await Promise.all([
    checkUser(host, guardToken),
    witnessToken === undefined ? undefined : checkUser(host, witnessToken),
  ]);
  say(`  sign-in guarded: ${as.detail}`);
  if (by !== undefined) say(`  sign-in's witness: ${by.detail}`);
}
if (guardToken !== undefined)
  say(
    witnessToken !== undefined
      ? "  sign-in has a witness: a second account, asked when the deploying one fails"
      : witnessFound !== undefined
        ? `  !! the witness account is refused before anything is uploaded (${witnessBefore!.detail}): left out, so one account's trouble reads as everyone's`
        : "  sign-in has no witness (GITHOST_GUARD_WITNESS): if the deploying account alone fails, the deploy rolls back as if everyone's had",
  );
/** The guard's ask with `token`, witnessed when there's a second account. */
function signedIn(token: string): () => Promise<Checked> {
  return witnessed(
    () => checkSignedIn(host, token),
    witnessToken === undefined
      ? undefined
      : () => checkSignedIn(host, witnessToken),
  );
}
const before = new Map<string, Before>();
if (guardToken === undefined)
  say(
    cf.dryRun
      ? "  (a dry run: sign-in isn't guarded)"
      : tokenFound === undefined
        ? `  !! git has no credential for https://${host}: sign-in isn't guarded, and nothing rolls back by itself`
        : `  !! the deploying agent's token is refused before anything is uploaded (${tokenBefore!.name}, ${tokenBefore!.detail}): sign-in isn't guarded, and nothing rolls back by itself. If nobody can sign in now, that isn't this deploy's doing.`,
  );
else
  for (const s of await Promise.all(
    order.map((role) => readServing(run, workerName(role))),
  ))
    before.set(s.worker, {
      worker: s.worker,
      version:
        s.versions.length === 1 && s.versions[0]!.percentage === 100
          ? s.versions[0]!.id
          : undefined,
    });
const rollBackTo = async (workers: readonly string[]): Promise<RolledBack> => {
  const rolled = await rollBack(
    workers.map((w) => before.get(w) ?? { worker: w, version: undefined }),
    async (args) => {
      const r = await run(args);
      return { code: r.code, said: said(r) };
    },
    stays,
  );
  ending = rolledBackEnding(rolled);
  return rolled;
};

step("Deploy");
ending = ENDINGS.partway;
const deployStart = new Date().toISOString();
const uploadDir = mkdtempSync(join(tmpdir(), "githost-selfhost-system-"));
process.on("exit", () => rmSync(uploadDir, { recursive: true, force: true }));
const logs = join(root, ".cloudflare/logs");
mkdirSync(logs, { recursive: true });
/** A Worker's upload of what's built in its directory. */
const deployOf = (role: Role): Deploy => {
  // --keep-live gives no secret: each declared one keeps the value the Worker has.
  const secretsFile = keepLive ? undefined : join(uploadDir, `${role}.json`);
  if (secretsFile !== undefined)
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
};
const buildFor = async (role: Role, env: Record<string, string> = {}) => {
  const r = await run(["build", "--mode", "production"], {
    cwd: roleDir(role),
    env: { [INSTANCE_ENV]: instanceFile, [COMMIT_VAR]: commit, ...env },
  });
  if (r.code !== 0) fail(`cf build (${role}) failed:\n${said(r)}`);
};
// A fresh instance: a Worker whose edge against the order binds one that isn't live yet (engine → api) goes up
// once without that edge, so its target can bind it, and again with it after its target (scripts/selfhost/order.ts).
const firsts = upFirst(order, (role) => liveShapes.has(workerName(role)));
for (const role of firsts) {
  say(
    `  ${workerName(role)}: first without its binding against the order, which isn't live yet; again with it later`,
  );
  await buildFor(role, { [WITHOUT_AGAINST_ENV]: "1" });
  const r = await cf.deploy(deployOf(role));
  if (r.code !== 0)
    fail(
      `cf deploy ${workerName(role)}, without its binding against the order, failed; nothing else is uploaded:\n${said(r)}`,
    );
  await buildFor(role);
}
const deployed = await deployInOrder(afterFirst(order, firsts).map(deployOf), {
  deploy: (d) => cf.deploy(d),
  say,
  keep: (worker, r) => {
    const at = new Date().toISOString().replace(/[:.]/g, "-");
    const logFile = join(logs, `${worker}-${at}.log`);
    writeFileSync(logFile, `${r.stdout}\n---- stderr ----\n${r.stderr}`);
    return relative(root, logFile);
  },
  ...(guardToken !== undefined
    ? {
        guard: () =>
          guardSignIn(
            { probe: signedIn(guardToken), say },
            { forMs: 0, everyMs: 10_000 },
          ),
        rollBack: (uploaded: readonly { worker: string }[]) =>
          rollBackTo(uploaded.map((d) => d.worker)),
      }
    : {}),
});
if (deployed !== undefined) {
  // Rolled back, or stopped partway on two versions: either way the admins hear it.
  if (guardToken !== undefined)
    say(
      `  ${await recordDeploy(host, guardToken, { version: recorded, outcome: "rolled_back", why: `${deployed.why}${asked}` })}`,
    );
  fail(deployed.message);
}
// Through the changeover: objects adopt the new code for up to five minutes after an upload, so a
// fault only the new objects have shows late (2026-12-17's did). Every Worker goes back if it does.
if (guardToken !== undefined) {
  say(
    `  sign-in through the changeover: GET /api/v3/user and MCP whoami every ${GUARD_EVERY_MS / 1000} s for ${CHANGEOVER_MS / 60_000} minutes`,
  );
  const failing = await guardSignIn(
    { probe: signedIn(guardToken), say },
    { forMs: CHANGEOVER_MS, everyMs: GUARD_EVERY_MS },
  );
  if (failing !== undefined) {
    const back = await rollBackTo(order.map((role) => workerName(role)));
    const after = await afterPartial(back, () => askOnce(guardToken));
    say(
      `  ${await recordDeploy(host, guardToken, { version: recorded, outcome: "rolled_back", why: `${rolledBackWhy(`Sign-in stopped working during the changeover (${failing.name}, ${failing.detail})`, back)}${asked}` })}`,
    );
    fail(
      [
        `sign-in stopped working during the changeover: ${failing.name}, ${failing.detail}`,
        "Rolling back, the last uploaded first:",
        ...back.lines.map((l) => `  ${l}`),
        ...(after === undefined ? [] : [after]),
        "Find why this commit refuses tokens before deploying it again.",
      ].join("\n"),
    );
  }
  say("  sign-in held through the changeover");
}
ending = ENDINGS.unchecked;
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
say(
  only === undefined
    ? `  ${order.length} Workers, each wholly on ${commit}`
    : `  ${workerName(only)} wholly on ${commit}; the other Workers as they were`,
);
// A rotation's step counts from here, when every Worker carries it, not from when it was kept.
const confirmedNow =
  keys !== undefined
    ? confirmRotations(keys, Date.now())
    : { keys: undefined, confirmed: [] };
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
// --only: web answers its own tag, and repo's Tenants theirs; another Worker has nothing to wait on here.
const watch = {
  web: only === undefined || only === "web",
  tenant: only === undefined || only === "repo",
};
const directoryDb = prod.repo.d1.find((d) => d.binding === "directory");
if (directoryDb === undefined) fail("repo declares no directory database");
const orgTenants =
  !watch.web && !watch.tenant
    ? []
    : orgTenantsOf(
        await mustJson<unknown>([
          "d1",
          "query",
          d1Ids[rn(directoryDb.name)]!,
          "--sql",
          ORG_TENANTS_SQL,
        ]),
      );
if (!watch.web && !watch.tenant)
  say(
    `  --only ${workerName(only ?? "web")}: neither web nor repo's Tenants, so nothing to wait for`,
  );
else if (orgTenants.length === 0)
  say("  no organization yet: nothing to wait for");
else {
  const tenantsSaid = `${orgTenants.length} organization Tenant${orgTenants.length === 1 ? "" : "s"}`;
  say(
    `  waiting until ${watch.web && watch.tenant ? `web and ${tenantsSaid} run` : watch.web ? `web runs ${commit}, asked about ${tenantsSaid},` : `${tenantsSaid} run`}${watch.web && !watch.tenant ? "" : ` ${commit}`} (at most 10 minutes)`,
  );
  const behindNow = await waitForObjects({
    host,
    tag: commit,
    tenants: orgTenants,
    say,
    watch,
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

step("Scripted clients");
{
  // A request shaped as Python's urllib sends it, which the zone's Browser Integrity Check refused.
  const url = `https://${host}/api/instance`;
  const r = await fetch(url, {
    headers: { "user-agent": SCRIPTED_AGENT },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => undefined);
  if (r === undefined)
    say(
      `  ${url} didn't answer yet (a new hostname takes minutes); not checked`,
    );
  else {
    const refused = scriptedRefusal(r.status, await r.text());
    if (refused !== null) fail(`${url} as ${SCRIPTED_AGENT}: ${refused}`);
    say(`  ${url} as ${SCRIPTED_AGENT}: ${r.status}`);
  }
}

step("As an agent: a push, MCP's whoami and a write");
{
  // scripts/selfhost/live-check.ts: until all three pass, since Durable Objects keep their old code
  // for minutes after a deploy, and a push across the two can fail while everything else answers.
  if (checkRepo === undefined) say(`  !! ${UNCHECKED}`);
  else {
    const failure = await endCheck(
      checkRepo,
      commit,
      inScope("mcp"),
      pushBefore,
      order.map(
        (role) =>
          before.get(workerName(role)) ?? {
            worker: workerName(role),
            version: undefined,
          },
      ),
    );
    if (failure !== undefined) {
      const samples = (await pushWatch?.stop()) ?? [];
      const landed = samples.filter((p) => p.checked.ok).length;
      fail(
        `${failure}\n\nThrough the changeover, ${landed} of ${samples.length} pushes landed.`,
      );
    }
  }
  if (pushWatch !== undefined) {
    // Through the changeover: every push from before the upload until now, small and large.
    const samples = await pushWatch.stop();
    const failed = samples.filter((p) => !p.checked.ok);
    say(
      `  through the changeover: ${samples.length - failed.length} of ${samples.length} pushes landed`,
    );
    for (const p of failed)
      say(`    FAILED at ${p.at}: ${p.checked.name}, ${p.checked.detail}`);
    if (failed.length > 0)
      say(
        "  !! pushes failed during the changeover: send the times to whoever owns receive (the git and repo Workers' logs have the rays)",
      );
  }
}

step("Done");
ending = heldEnding(checkRepo !== undefined);
if (checkRepo === undefined) say(`  !! ${UNCHECKED}`);
if (guardToken !== undefined)
  say(
    `  the deploy: ${await recordDeploy(host, guardToken, { version: recorded, outcome: "held" })}`,
  );
if (gaps !== undefined && gaps.assumed.length > 0)
  say(
    `  routes taken as in place, unread (the token can't read the zone's routes):\n    ${gaps.assumed.join("\n    ")}`,
  );
if (backupNote !== undefined)
  say(
    `  the way back: redeploy the backup's commit and restore onto it: ${backupNote}`,
  );
if (noBackup !== undefined)
  say(
    `  !! deployed WITHOUT a recent verified backup: ${noBackup}\n  !! take one now: until then a bad deploy has no way back`,
  );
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
    : own.ADMIN_CLAIM === undefined
      ? `  ${claimPage} isn't claimed yet; its link is in the secrets folder`
      : `\n  Claim the first administrator account (one use; anyone with this link can claim it). A new hostname\n  can take some minutes to answer, while Cloudflare makes its certificate:\n  ${claimPage}?code=${own.ADMIN_CLAIM}`,
);

/**
 * Work as an agent until it works: a push, MCP's whoami and an MCP write, since Durable Objects keep
 * their old code for minutes after a deploy, and a push across the two can fail while everything else
 * answers (scripts/selfhost/live-check.ts). Answers what to do when it never did, or undefined.
 */
async function endCheck(
  repo: string,
  commit: string,
  /** mcp names its own commit: with --only another Worker, it's still the one before. */
  mcpDeployed: boolean,
  pushBefore: Checked | undefined,
  previous: readonly Before[],
): Promise<string | undefined> {
  const token = gitToken(host);
  if (token === undefined)
    return `git has no credential for https://${host} any more, so nothing checked that a push works: push to ${repo} by hand.`;
  const identity = gitIdentity(root);
  const startedAt = Date.now();
  const { passed, last } = await untilAllPass(
    async () => {
      const stamp = `${commit} ${new Date().toISOString()}`;
      return [
        await checkPush(host, repo, stamp, identity),
        await checkWhoami(host, token, mcpDeployed ? commit : undefined),
        await checkWrite(host, token, repo, stamp),
      ];
    },
    { deadline: startedAt + 10 * 60_000, everyMs: 20_000, say },
  );
  for (const c of last)
    say(`  ${c.ok ? "ok" : "FAILED"}: ${c.name}, ${c.detail}`);
  if (passed) {
    say(
      `  all three passed, ${Math.round((Date.now() - startedAt) / 1000)} s after the check began`,
    );
    return undefined;
  }
  return endCheckFailure({
    host,
    repo,
    commit,
    last,
    pushBefore,
    ...wayBack(previous),
    env: {
      CLOUDFLARE_AUTH_PROFILE: authProfile(),
      CLOUDFLARE_ACCOUNT_ID: accountId,
    },
  });
}

/** Whether sign-in works now: asked once, and again after 10 s if that failed. */
function askOnce(token: string): Promise<Checked | undefined> {
  return guardSignIn(
    { probe: signedIn(token), say },
    { forMs: 0, everyMs: 10_000 },
  );
}

/**
 * Shows this deploy as a deployment on the deploys repository, when there is one: begun here (or, with
 * --resume, found as the cut deploy began it), and ended with `ending` as this process exits, however it
 * does (scripts/selfhost/deployment.ts). Never fails the deploy.
 */
async function showDeployment(resumed: boolean): Promise<void> {
  if (deploysRepo === undefined || cf.dryRun) return;
  step(`The deploy, on ${deploysRepo}`);
  const token = gitToken(host);
  if (token === undefined) {
    say(`  !! not recorded: git has no credential for https://${host}`);
    return;
  }
  const dirty = headCommit().endsWith("-dirty");
  const target = {
    origin: `https://${host}`,
    token,
    repo: deploysRepo,
    sha: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    environment: env === "prod" ? "production" : "staging",
    description: `${only === undefined ? "Every Worker" : `Only ${workerName(only)}`}${dirty ? ", with changes that aren't committed" : ""}`,
    whole: only === undefined,
  } as const;
  let id = resumed ? await find(target) : undefined;
  if (id === undefined) {
    const begun = await begin(target);
    id = begun.id;
    say(`  ${begun.line}`);
  } else say(`  deployment ${id}, from before`);
  process.on("exit", () => say(`\n  ${endAtExit(target, id, ending)}`));
}

/**
 * --resume (scripts/selfhost/resume.ts): the guard of a deploy whose machine was cut, from what
 * Cloudflare says each Worker serves. Uploads nothing; rolls back only if sign-in fails.
 */
async function resume(): Promise<void> {
  const target = headCommit();
  step(
    `Resuming the deploy of ${target}${only !== undefined ? `, --only ${workerName(only)}` : ""}`,
  );
  const order = deployOrder().filter(inScope);
  /** The commit each Worker served before this one. */
  const served: LiveTag[] = [];
  const standings = await Promise.all(
    order.map(async (role) => {
      const worker = workerName(role);
      const list = await mustJson<{
        deployments?: {
          created_on: string;
          versions: { version_id: string; percentage: number }[];
        }[];
      }>(["workers", "deployments", "list", "--worker", worker]);
      // Newest first; the tags of the newest few, until one is on another commit (the way back).
      const sorted = [...(list.deployments ?? [])].sort(
        (a, b) => Date.parse(b.created_on) - Date.parse(a.created_on),
      );
      const past: PastDeployment[] = [];
      for (const d of sorted.slice(0, 5)) {
        const one =
          d.versions.length === 1 && d.versions[0]!.percentage === 100
            ? d.versions[0]!.version_id
            : undefined;
        const tag =
          one === undefined
            ? undefined
            : ((
                await mustJson<{ annotations?: Record<string, string> }>([
                  "workers",
                  "versions",
                  "get",
                  one,
                  "--worker",
                  worker,
                ])
              ).annotations?.["workers/tag"] ?? undefined);
        past.push({ createdOn: d.created_on, version: one, tag });
        if (tag !== undefined && tag !== target) break;
      }
      const earlier = past.find((d) => d.tag !== target);
      if (earlier !== undefined)
        served.push({ worker, tag: earlier.tag ?? null });
      return standingOf(worker, past, target);
    }),
  );
  const plan = resumePlan(standings, Date.now(), CHANGEOVER_MS);
  for (const s of standings)
    say(
      `  ${s.worker}: ${s.uploaded ? `on ${target} since ${new Date(s.at!).toISOString()}` : `not on ${target}`}; before it, ${s.previous ?? "no version on another commit"}`,
    );
  const token = gitToken(host);
  if (token === undefined)
    fail(
      `git has no credential for https://${host}, so sign-in can't be asked; check it by hand`,
    );
  ending = ENDINGS.partway;
  await showDeployment(true);
  const rollBackUploaded = async () => {
    const rolled = await rollBack(
      plan.uploaded,
      async (args) => {
        const r = await run(args);
        return { code: r.code, said: said(r) };
      },
      cantGoBack(gitIn(root), "HEAD", served, folders, ROLLBACK_FLOOR.readable),
    );
    ending = rolledBackEnding(rolled);
    return rolled;
  };
  if (plan.missing.length > 0) {
    // A deploy cut partway: what it uploaded is live beside what it didn't. Sign-in is asked once;
    // finishing is the deploy's own work, which uploads every Worker and guards from the start.
    const failing = await guardSignIn(
      { probe: signedIn(token), say },
      { forMs: 0, everyMs: GUARD_EVERY_MS },
    );
    if (failing !== undefined) {
      const back = await rollBackUploaded();
      const after = await afterPartial(back, () => askOnce(token));
      fail(
        [
          `sign-in fails with the deploy cut partway: ${failing.name}, ${failing.detail}`,
          "Rolling back, the last uploaded first:",
          ...back.lines.map((l) => `  ${l}`),
          ...(after === undefined ? [] : [after]),
        ].join("\n"),
      );
    }
    fail(
      `sign-in works, but ${plan.missing.join(", ")} ${plan.missing.length === 1 ? "isn't" : "aren't"} on ${target}: run the same deploy again, without --resume, to finish it`,
    );
  }
  say(
    `  sign-in for the rest of the changeover: GET /api/v3/user and MCP whoami every ${GUARD_EVERY_MS / 1000} s for ${Math.ceil(plan.guardForMs / 1000)} s more`,
  );
  const failing = await guardSignIn(
    { probe: signedIn(token), say },
    { forMs: plan.guardForMs, everyMs: GUARD_EVERY_MS },
  );
  if (failing !== undefined) {
    const back = await rollBackUploaded();
    const after = await afterPartial(back, () => askOnce(token));
    fail(
      [
        `sign-in stopped working during the changeover: ${failing.name}, ${failing.detail}`,
        "Rolling back, the last uploaded first:",
        ...back.lines.map((l) => `  ${l}`),
        ...(after === undefined ? [] : [after]),
        "Find why this commit refuses tokens before deploying it again.",
      ].join("\n"),
    );
  }
  say(`  sign-in held: every Worker is on ${target}`);
  ending = ENDINGS.unchecked;
  step("As an agent: a push, MCP's whoami and a write");
  if (checkRepo === undefined) {
    say(`  !! ${UNCHECKED}`);
    ending = heldEnding(false);
    return;
  }
  const failure = await endCheck(
    checkRepo,
    target,
    inScope("mcp"),
    undefined,
    plan.uploaded,
  );
  if (failure !== undefined) fail(failure);
  ending = heldEnding(true);
}

/**
 * --ref (scripts/selfhost/ref.ts): resolve the ref, refuse it below the rollback floor, then run the
 * same command from a worktree of it, and end as it does.
 */
async function handOver(ref: string): Promise<never> {
  step(`The commit to deploy (--ref ${ref})`);
  const git = gitIn(root);
  const resolved = resolveRef(git, ref);
  if ("error" in resolved) fail(resolved.error);
  const { sha, from } = resolved;
  say(`  ${sha.slice(0, 12)}, ${from}`);
  const below = floorProblem(git, sha, ROLLBACK_FLOOR);
  if (below !== undefined) fail(below);
  say(`  it holds the rollback floor ${ROLLBACK_FLOOR.commit.slice(0, 12)}`);
  let dir: string;
  try {
    dir = refWorktree(root, git, sha, say);
  } catch (e) {
    fail((e as Error).message);
  }
  step(`Handing over to ${relative(root, dir)}'s own pnpm selfhost`);
  // Stopping this run stops that one, `cf` included (scripts/selfhost/ref.ts runHandedOver).
  const code = await runHandedOver(
    process.execPath,
    [
      join(dir, "scripts/selfhost-system.ts"),
      ...childArgs(process.argv.slice(2), process.cwd(), resolve(flags.config)),
    ],
    {
      ...process.env,
      [REF_ENV]: ref,
      // The Rust builds share this checkout's target folder: only what differs compiles again.
      CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? join(root, "target"),
    },
  );
  process.exit(code);
}
