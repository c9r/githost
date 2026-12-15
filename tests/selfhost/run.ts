#!/usr/bin/env node
// The gate's proof of `pnpm selfhost`, short of a Cloudflare account: dry runs of the real `cf`
// against a stand-in of Cloudflare's API (scripts/selfhost/dry-api.ts) and the stand-in registries.
// The first two runs build both Workers for their instance and check each with `cf deploy
// --dry-run`; the rest are quick (GITHOST_SELFHOST_DEPLOY_CHECK=skip): the same run, its deploys
// recorded without building.
//
// 1. main's own resources, on a fresh pretend account: everything is created, both Workers deploy
//    in first-run order, and the first deploy gives the gateway every secret it declares.
// 2. Resources with what's coming (a second D1 database), a prefix, sign-in and the acceptance
//    interface configured: every database is created and its id resolved, every name carries the
//    prefix, and the right secrets are generated.
// 3. Rerun on the same account (the upgrade): nothing is created, no secret but SETUP_TOKEN is
//    replaced, the gateway deploys before the web UI. A secret the Worker lost, or one a rerun
//    newly declares, is passed with that deploy.
// 4. --new-claim issues a new claim, and only that; --rotate replaces exactly what it names.
// 5. The secrets folder: every value kept, mode 600, outside the checkout.
// 6. Versions, required stops, reserved logins, unused resources.
// 7. The preflight: an account without R2 and a hostname with a DNS record are refused together,
//    before anything is built or created; a zone off Cloudflare's nameservers is warned about; a
//    real deploy from uncommitted changes to tracked files is refused, and one off a release warned.
// 8. The post-deploy sync; image tags.
//
//   node tests/selfhost/run.ts [--no-build]
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resources as gatewayResources } from "../../apps/gateway/resources.ts";
import type {
  GatewayResources,
  QueueConsumer,
} from "../../apps/gateway/resources.ts";
import { dryCf } from "../../scripts/selfhost/cf.ts";
import type { DryState, LogEntry } from "../../scripts/selfhost/dry-api.ts";
import {
  dockerfileInputs,
  imageTag,
  root,
} from "../../scripts/selfhost/images.ts";
import type { Instance } from "../../scripts/selfhost/instance.ts";
import { parseJsonc } from "../../scripts/selfhost/jsonc.ts";
import { StillFilling, migrate } from "../../scripts/selfhost/migrate.ts";
import type { MigrateOptions } from "../../scripts/selfhost/migrate.ts";
import {
  checkCheckout,
  checkHostname,
} from "../../scripts/selfhost/preflight.ts";
import type { Finding, Lookup } from "../../scripts/selfhost/preflight.ts";
import { covered, LIFECYCLE } from "../../scripts/selfhost/lifecycle.ts";
import {
  contractPlan,
  deployTag,
  missingCommit,
} from "../../scripts/selfhost/across.ts";
import { LEGACY_TEMPLATE } from "../../scripts/selfhost/prune.ts";
import { inside, readEnvFile } from "../../scripts/selfhost/secrets.ts";
import { gitIn } from "../../scripts/selfhost/stops.ts";

/** What a dry run's log file records, with its stdout. */
interface DryRun {
  log: LogEntry[];
  created: string[];
  put: string[];
  stdout: string;
}
/** The record of what an instance deployed (selfhost/deployed.json). */
interface Deployed {
  version: string;
  commit: string;
  floor?: { version: string; commit: string };
}
/** The instance config file, as far as these checks read it. */
interface InstanceConfig {
  host?: string;
  prefix?: string;
  acceptance?: boolean;
  accountId?: string;
  rateLimitNamespace?: string;
  signin: { oidc: { name: string } };
}
type MigrateFetch = NonNullable<MigrateOptions["fetch"]>;
/** A stand-in route for `migrate`'s fetch, counting its calls. */
type Route = MigrateFetch & { calls: () => number };

const dir = mkdtempSync(join(tmpdir(), "githost-selfhost-test-"));
let failures = 0;
let built = process.argv.includes("--no-build");
/** Runs that build both Workers and check them with `cf deploy --dry-run`; the rest are quick. */
let fullRuns = 2;
const t0 = Date.now();

async function check(name: string, fn: () => void | Promise<void>) {
  const t = Date.now();
  try {
    await fn();
    console.log(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(0)} s)`);
  } catch (e) {
    failures++;
    console.log(
      `FAIL ${name}\n     ${(e as Error).message.split("\n").join("\n     ")}`,
    );
  }
}
function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const eqSet = (a: Iterable<string>, b: Iterable<string>, what: string) => {
  const x = [...a].sort().join(", ");
  const y = [...b].sort().join(", ");
  assert(x === y, `${what}: got [${x}], want [${y}]`);
};
const readJson = <T>(f: string): T => JSON.parse(readFileSync(f, "utf8")) as T;

/** One dry run; returns its log (Cloudflare API calls and deploys, what it created, which secrets it set). */
function selfhost(
  name: string,
  args: string[],
  env: Record<string, string> = {},
): DryRun {
  const logFile = join(dir, `${name}.log.json`);
  const out = join(dir, `${name}.out`);
  const full = fullRuns > 0;
  let stdout: Buffer;
  try {
    stdout = execFileSync(
      process.execPath,
      [
        join(root, "scripts/selfhost.ts"),
        "--dry-run",
        ...(built ? ["--no-build"] : []),
        ...args,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          GITHOST_SELFHOST_LOG: logFile,
          ...(full ? {} : { GITHOST_SELFHOST_DEPLOY_CHECK: "skip" }),
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 << 20,
      },
    );
  } catch (x) {
    const e = x as Error & { stdout: Buffer; stderr: Buffer; status: number };
    writeFileSync(out, `${e.stdout.toString()}\n${e.stderr.toString()}`);
    throw new Error(
      `${name}: pnpm selfhost --dry-run exited ${String(e.status)}; output in ${out}\n${String(e.stdout).split("\n").slice(-15).join("\n")}${e.stderr.toString()}`,
    );
  }
  built = true;
  if (full) fullRuns--;
  return {
    ...readJson<Omit<DryRun, "stdout">>(logFile),
    stdout: String(stdout),
  };
}
/** Each deploy, as "<Worker> <instance file>". */
const deploys = (r: DryRun) =>
  r.log
    .filter((l) => l.effect === "deploy")
    .map((l) => `${l.worker ?? "?"} ${l.instance ?? "?"}`);
/** An instance file the last dry run wrote (scripts/selfhost/instance.ts): one folder per hostname. */
const instanceFile = (first = false) => {
  const base = join(root, ".cloudflare/selfhost-dry-run");
  const [latest] = readdirSync(base)
    .map((h) => join(base, h, "instance.json"))
    .filter((f) => existsSync(f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  assert(latest !== undefined, "no instance written");
  return first ? join(latest, "..", "instance-first.json") : latest;
};
const instance = (first = false) => readJson<Instance>(instanceFile(first));
const stateOf = (file: string) => readJson<DryState>(file);
/** The pretend account's D1 database, as the stand-in keeps it: a SQLite file. */
const d1File = (stateFile: string, name: string) => {
  const db = stateOf(stateFile).d1.find((d) => d.name === name);
  assert(db !== undefined, `${stateFile}: no D1 database ${name}`);
  return join(`${stateFile}.d1`, `${db.uuid}.sqlite`);
};
const secretsFolder = (stateFile: string) => `${stateFile}.secrets`;

const production = gatewayResources("production");
const resourcesFile = (name: string, r: GatewayResources) => {
  const f = join(dir, `${name}.resources.json`);
  writeFileSync(f, JSON.stringify(r, null, 2));
  return f;
};

// 1. main's resources, fresh.
let r1!: DryRun;
await check(
  "main's resources on a fresh account: creates everything, deploys gateway (no WEB), web, gateway, every declared secret given",
  () => {
    const st = join(dir, "main-state.json");
    r1 = selfhost("main", [
      "--host",
      "git.example.com",
      "--config",
      join(dir, "main.jsonc"),
      "--state",
      st,
    ]);
    const queues = new Set([
      ...production.queues.producers.map((q) => q.queue),
      ...production.queues.consumers.flatMap((c) => [
        c.queue,
        ...(c.deadLetterQueue !== undefined ? [c.deadLetterQueue] : []),
      ]),
    ]);
    for (const q of queues)
      assert(r1.created.includes(`queue ${q}`), `queue ${q} not created`);
    for (const b of production.r2)
      assert(
        r1.created.includes(`R2 bucket ${b.name}`),
        `bucket ${b.name} not created`,
      );
    for (const d of production.d1)
      assert(r1.created.includes(`D1 ${d.name}`), `D1 ${d.name} not created`);
    assert(
      r1.created.includes("R2 lifecycle expire-fetch-tmp") &&
        r1.created.includes("R2 lifecycle expire-ci-live") &&
        r1.created.includes("R2 lifecycle abort-multipart") &&
        r1.created.includes("R2 lifecycle expire-ci"),
      "lifecycle rules not added",
    );
    eqSet(
      r1.put,
      [
        "INTERNAL_SECRET",
        "AUTH_SECRET",
        "JOB_TOKEN_KEYS",
        "CI_SECRETS_KEYS",
        "SETUP_TOKEN",
        "ADMIN_CLAIM",
        "VAPID_KEYS",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
      ],
      "secrets set",
    );
    const inst = instance();
    assert(
      !("VAPID_SUBJECT" in inst.vars),
      "VAPID_SUBJECT set without push.subject",
    );
    assert(
      deploys(r1).join(", ") ===
        "githost-gateway instance-first.json, githost-web instance.json, githost-gateway instance.json",
      `deploy order: ${deploys(r1).join(", ")}`,
    );
    // The first deploy declares exactly what it gives (cf refuses a declared secret a Worker that
    // doesn't exist yet isn't given: deps.md, sh-cfdeploy), and the gateway ends with all of them.
    const firstDeploy = r1.log.find((l) => l.effect === "deploy");
    assert(
      firstDeploy?.args.includes("--secrets-file") === true,
      "the first deploy has no --secrets-file",
    );
    eqSet(
      instance(true).resources.secrets,
      r1.put,
      "the first deploy's declared secrets",
    );
    eqSet(
      stateOf(st).workers["githost-gateway"]?.secrets ?? [],
      inst.resources.secrets,
      "the gateway's secrets",
    );
    // Each consumer's batch is production's (apps/gateway/test/batches.test.ts holds resources.ts
    // to the code's BATCHES): a self-hosted instance is a production too.
    const sizes = (cs: readonly QueueConsumer[]) =>
      JSON.stringify(
        Object.fromEntries(cs.map((c) => [c.queue, c.maxBatchSize])),
      );
    assert(
      sizes(inst.resources.queues.consumers) ===
        sizes(production.queues.consumers),
      `batch sizes ${sizes(inst.resources.queues.consumers)}, production's ${sizes(production.queues.consumers)}`,
    );
    const first = instance(true);
    assert(
      !first.withWeb &&
        !first.resources.services.some((s) => s.binding === "WebService"),
      "the first gateway deploy binds WEB",
    );
    // The web UI's Build Output names this instance's Workers, with no public URL of its own.
    const web = readJson<{
      name: string;
      workersDev: boolean;
      env: Record<string, { worker?: string }>;
    }>(
      join(
        root,
        "apps/web/.cloudflare/output/v1/workers/default/worker.config.json",
      ),
    );
    assert(
      web.name === "githost-web" &&
        web.env.GatewayService?.worker === "githost-gateway" &&
        !web.workersDev,
      `web: ${JSON.stringify(web)}`,
    );
  },
);

// 2. What's coming, with every option.
const acmeResources = resourcesFile("acme", {
  ...production,
  d1: [
    ...production.d1,
    {
      binding: "DB_INDEX",
      name: "githost-index",
      migrationsDir: "migrations/d1-index",
    },
  ],
});
const acmeCfg = join(dir, "acme.jsonc");
writeFileSync(
  acmeCfg,
  JSON.stringify({
    signin: {
      oidc: { issuer: "https://idp.example.com", name: "Okta" },
    },
    rateLimitNamespace: "4242",
    push: { subject: "mailto:ops@acme.dev" },
    eventShards: 3,
  }),
);
const acmeState = join(dir, "acme-state.json");
// The sign-in providers' credentials, in the secrets folder beside the pretend account: fakes made
// at run time, never in a real key's shape.
const fake = () => `fake-${randomBytes(9).toString("hex")}`;
const acmeSignin = {
  GITHUB_CLIENT_ID: `Iv1.${fake()}`,
  GITHUB_CLIENT_SECRET: fake(),
  OIDC_CLIENT_ID: fake(),
  OIDC_CLIENT_SECRET: fake(),
};
const writeAuth = (folder: string, values: Record<string, string>) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(folder, "githost-auth.prod.env"),
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(""),
    { mode: 0o600 },
  );
};
writeAuth(`${acmeState}.secrets`, acmeSignin);
/** What every acme run gives the gateway: the providers' credentials, under the gateway's names. */
const SIGNIN_PUT = [
  "AUTH_GITHUB_CLIENT_ID",
  "AUTH_GITHUB_CLIENT_SECRET",
  "AUTH_OIDC_CLIENT_ID",
  "AUTH_OIDC_CLIENT_SECRET",
];
const acmeArgs = [
  "--host",
  "code.acme.dev",
  "--prefix",
  "acme",
  "--acceptance",
  "--config",
  acmeCfg,
  "--resources",
  acmeResources,
  "--state",
  acmeState,
];
let r2!: DryRun;
await check(
  "D1, prefix, sign-in and acceptance: databases created and resolved, names prefixed, secrets generated",
  () => {
    r2 = selfhost("acme", acmeArgs);
    assert(
      r2.created.includes("D1 acme-accounts") &&
        r2.created.includes("D1 acme-index"),
      `D1 not created: ${r2.created.join(",")}`,
    );
    assert(
      r2.created.includes("D1 acme-accounts read replication") &&
        r2.created.includes("D1 acme-index read replication"),
      `read replication not turned on: ${r2.created.join(",")}`,
    );
    assert(
      !r2.created.some((c) => /githost-/.test(c)),
      `unprefixed resource: ${r2.created.filter((c) => /githost-/.test(c)).join(",")}`,
    );
    eqSet(
      r2.put,
      [
        "INTERNAL_SECRET",
        "AUTH_SECRET",
        "JOB_TOKEN_KEYS",
        "SETUP_TOKEN",
        "ADMIN_CLAIM",
        "ACCEPTANCE_TOKEN",
        ...SIGNIN_PUT,
        "VAPID_KEYS",
        "CI_SECRETS_KEYS",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
      ],
      "secrets set",
    );
    const inst = instance();
    const gw = inst.resources;
    const state = stateOf(acmeState);
    for (const d of gw.d1) {
      const real = state.d1.find((x) => x.name === d.name);
      assert(
        real !== undefined && real.uuid === d.id,
        `${d.binding}: id ${String(d.id)} isn't ${d.name}'s`,
      );
    }
    assert(
      inst.gateway === "acme-gateway" &&
        inst.web === "acme-web" &&
        inst.host === "code.acme.dev",
      `names: ${inst.gateway} ${inst.web} ${inst.host}`,
    );
    // The custom domain: the stand-in records the DNS record a deploy's custom domain makes.
    assert(
      (state.dns?.records?.["code.acme.dev"] ?? []).length > 0,
      "the deploy made no custom domain",
    );
    // The dev clock moves Date.now and every alarm (apps/gateway/src/devclock.ts): only a local
    // serve may turn it on, never a deployed config or command.
    assert(
      !("DEV_CLOCK" in inst.vars) &&
        !r1.log.some((l) => l.args.some((x) => x.includes("DEV_CLOCK"))),
      "a deployed gateway sets DEV_CLOCK",
    );
    assert(
      inst.vars.VAPID_SUBJECT === "mailto:ops@acme.dev",
      `VAPID_SUBJECT ${String(inst.vars.VAPID_SUBJECT)}`,
    );
    assert(
      inst.vars.PUBLIC_ORIGIN === "https://code.acme.dev",
      `PUBLIC_ORIGIN ${String(inst.vars.PUBLIC_ORIGIN)}`,
    );
    assert(
      inst.vars.AUTH_OIDC_ISSUER === "https://idp.example.com" &&
        inst.vars.AUTH_OIDC_NAME === "Okta",
      "sign-in vars",
    );
    // A client id is a secret: never a var, never in the instance file, never printed.
    assert(
      !Object.keys(inst.vars).some((k) =>
        /^AUTH_\w+_CLIENT_(ID|SECRET)$/.test(k),
      ),
      `a client credential is a var: ${Object.keys(inst.vars).join(", ")}`,
    );
    const rendered = readFileSync(instanceFile(), "utf8");
    for (const v of Object.values(acmeSignin))
      assert(
        !rendered.includes(v) && !r2.stdout.includes(v),
        "a sign-in credential reached the instance file or the output",
      );
    // The callbacks it prints are the gateway's own (src/signin/providers.ts callbackUrl; tests/signin drives them).
    const cb = readFileSync(
      join(root, "apps/gateway/src/signin/providers.ts"),
      "utf8",
    ).match(/callbackUrl[^`]*`\$\{origin\}(\/[^`]*)\$\{id\}(\/[^`]*)`/);
    assert(cb !== null, "can't find callbackUrl in src/signin/providers.ts");
    for (const id of ["github", "google", "oidc"]) {
      const url = `https://code.acme.dev${cb[1]}${id}${cb[2]}`;
      assert(r2.stdout.includes(url), `the summary doesn't print ${url}`);
    }
    assert(
      gw.ratelimits.length >= 2 &&
        gw.ratelimits.every(
          (x, i) =>
            Number(x.namespaceId) ===
            4242 +
              Number(production.ratelimits[i]!.namespaceId) -
              Number(production.ratelimits[0]!.namespaceId),
        ) &&
        new Set(gw.ratelimits.map((x) => x.namespaceId)).size ===
          gw.ratelimits.length,
      "rate limit namespaces: 4242 for the first limiter, the others at their distance from it, none shared",
    );
    // eventShards 3, from before one queue each (scripts/selfhost/render.ts drainShards): shards 1
    // and 2 of each queue drain through consumers configured as shard 0's, nothing sends to them,
    // and the run says to remove eventShards once they're empty.
    assert(inst.vars.EVENT_SHARDS === undefined, "EVENT_SHARDS is set");
    assert(
      gw.queues.producers.every((p) => !/-\d+$/.test(p.queue)),
      `a producer on a shard queue: ${JSON.stringify(gw.queues.producers)}`,
    );
    for (const queue of ["acme-events", "acme-index", "acme-notify-deliver"]) {
      const c0 = gw.queues.consumers.find((c) => c.queue === queue);
      for (const i of [1, 2]) {
        const c = gw.queues.consumers.find((x) => x.queue === `${queue}-${i}`);
        assert(
          c0 !== undefined &&
            JSON.stringify({ ...c, queue }) === JSON.stringify(c0),
          `${queue}-${i} doesn't drain as ${queue} does: ${JSON.stringify(c)}`,
        );
      }
    }
    assert(
      r2.stdout.includes("eventShards is set") &&
        r2.stdout.includes("acme-events-1"),
      "the run doesn't say to remove eventShards once its queues drain",
    );
    assert(
      [...gw.queues.producers, ...gw.queues.consumers].every(
        (q) =>
          q.queue.startsWith("acme-") &&
          (!("deadLetterQueue" in q) ||
            q.deadLetterQueue === undefined ||
            q.deadLetterQueue.startsWith("acme-")),
      ),
      "queue names",
    );
    assert(
      gw.r2.every((b) => b.name === "acme-packs"),
      "bucket name",
    );
    assert(
      gw.services.every((s) => s.service === "acme-web"),
      "WEB binding",
    );
    for (const c of gw.containers)
      assert(
        c.name.startsWith("acme-") &&
          /^registry\.cloudflare\.com\/[0-9a-f]{32}\/githost-(engine|runner)@sha256:[0-9a-f]{64}$/.test(
            c.image ?? "",
          ),
        `${c.className}/${c.key}: ${c.name} ${String(c.image)}`,
      );
    const web = readJson<{
      name: string;
      workersDev: boolean;
      previewUrls: boolean;
      env: Record<string, { worker?: string }>;
    }>(
      join(
        root,
        "apps/web/.cloudflare/output/v1/workers/default/worker.config.json",
      ),
    );
    assert(
      web.name === "acme-web" &&
        web.env.GatewayService?.worker === "acme-gateway" &&
        !web.workersDev &&
        !web.previewUrls,
      `web: ${JSON.stringify(web)}`,
    );
  },
);

// 3. The upgrade: the same command again.
await check(
  "rerun (the upgrade): creates nothing, keeps every secret but SETUP_TOKEN, deploys gateway then web",
  () => {
    const r3 = selfhost("acme-again", acmeArgs);
    assert(
      r2.stdout.includes("skipped: no deploy record") &&
        r3.stdout.includes("skipped: the instance already runs this commit"),
      "the contract step: a first deploy skips for want of a record, a rerun of the same commit has nothing to pair",
    );
    eqSet(r3.created, [], "created");
    eqSet(r3.put, ["SETUP_TOKEN", ...SIGNIN_PUT], "secrets set");
    assert(
      r3.log.every((l) => l.effect !== "create"),
      "a create command ran",
    );
    assert(
      deploys(r3).join(", ") ===
        "acme-gateway instance.json, acme-web instance.json",
      `deploy order: ${deploys(r3).join(", ")}`,
    );
  },
);

await check(
  "across a deploy: the contract check runs against the recorded commit or says why not; the tag names host, time and commit",
  () => {
    const head = gitIn(root)("rev-parse", "HEAD")!;
    const other = gitIn(root)("rev-parse", "HEAD~1")!;
    const target = { version: head, commit: head };
    const deployed = { version: other, commit: other };
    const base: Parameters<typeof contractPlan>[0] = {
      deployed,
      target,
      dryRun: false,
      hasScript: true,
      skipFlag: false,
    };
    const plan = contractPlan(base);
    assert(
      plan.run && plan.other === other,
      "a deploy over a record pairs with its commit",
    );
    const why = (o: Partial<typeof base>) => {
      const p = contractPlan({ ...base, ...o });
      return p.run ? "runs" : p.why;
    };
    assert(
      why({ deployed: null }).startsWith("no deploy record"),
      "first deploy",
    );
    assert(
      why({ deployed: { version: head, commit: head } }) ===
        "the instance already runs this commit",
      "same commit",
    );
    assert(why({ dryRun: true }).startsWith("a dry run"), "dry run");
    assert(why({ hasScript: false }).includes("predates"), "an older checkout");
    assert(
      why({ skipFlag: true }).startsWith("--no-contract"),
      "--no-contract",
    );
    assert(
      missingCommit(gitIn(root), other) === undefined,
      "a commit the checkout has",
    );
    assert(
      missingCommit(gitIn(root), "0".repeat(40))?.includes("git fetch") ===
        true,
      "a commit it lacks is refused with what to do",
    );
    const tag = deployTag(
      "githost.ai",
      head,
      new Date(Date.UTC(2026, 11, 5, 9, 7)),
    );
    assert(
      tag === `deployed/githost.ai/20261205-0907-${head.slice(0, 9)}`,
      `tag ${tag}`,
    );
    assert(
      gitIn(root)("check-ref-format", `refs/tags/${tag}`) !== null,
      "a valid ref name",
    );
  },
);

await check(
  "secrets: a secret the gateway lacks is given from the folder, a newly declared one with its deploy, and the stand-in refuses one neither had nor given",
  async () => {
    // The Worker lost AUTH_SECRET (or never had it): the folder's value goes with the deploy.
    const folder = join(secretsFolder(acmeState), "githost-gateway.prod.env");
    const before = readEnvFile(folder);
    const st = stateOf(acmeState);
    const w = st.workers["acme-gateway"];
    assert(w !== undefined, "no acme-gateway");
    w.secrets = w.secrets.filter((s) => s !== "AUTH_SECRET");
    writeFileSync(acmeState, JSON.stringify(st));
    const lost = selfhost("acme-lost", acmeArgs);
    eqSet(
      lost.put,
      ["SETUP_TOKEN", "AUTH_SECRET", ...SIGNIN_PUT],
      "secrets set",
    );
    assert(
      readEnvFile(folder).AUTH_SECRET === before.AUTH_SECRET,
      "AUTH_SECRET was made anew, not taken from the folder",
    );
    // A rerun that newly declares secrets (Google sign-in set up since): they're given then.
    const authDir = secretsFolder(acmeState);
    writeAuth(authDir, {
      ...acmeSignin,
      GOOGLE_CLIENT_ID: "g.apps",
      GOOGLE_CLIENT_SECRET: fake(),
    });
    const google = selfhost("acme-google", acmeArgs);
    writeAuth(authDir, acmeSignin);
    eqSet(
      google.put,
      [
        "SETUP_TOKEN",
        ...SIGNIN_PUT,
        "AUTH_GOOGLE_CLIENT_ID",
        "AUTH_GOOGLE_CLIENT_SECRET",
      ],
      "secrets set",
    );
    assert(
      instance().resources.secrets.includes("AUTH_GOOGLE_CLIENT_SECRET") &&
        (stateOf(acmeState).workers["acme-gateway"]?.secrets ?? []).includes(
          "AUTH_GOOGLE_CLIENT_SECRET",
        ),
      "the new secret isn't declared, or the gateway doesn't have it",
    );
    // The stand-in holds cf deploy to Cloudflare's rule (deps.md, sh-cfdeploy): a declared secret
    // the Worker neither has nor is given fails the deploy, on a new Worker and an existing one.
    const standIn = join(dir, "standin-state.json");
    const inst: Instance = {
      gateway: "x-gateway",
      web: "x-web",
      host: "x.example.com",
      vars: {},
      withWeb: true,
      resources: { ...production, secrets: ["ONE"] },
    };
    const instFile = join(dir, "standin-instance.json");
    writeFileSync(instFile, JSON.stringify(inst));
    const secretsFile = join(dir, "standin-secrets.json");
    writeFileSync(secretsFile, JSON.stringify({ ONE: "1" }));
    const cf = await dryCf({ stateFile: standIn, check: false });
    try {
      const d = { dir: root, worker: "x-gateway", instance: instFile };
      const fresh = await cf.deploy(d);
      assert(
        fresh.code === 1 &&
          /required secrets have not been set: ONE/.test(fresh.stderr) &&
          /does not exist yet/.test(fresh.stderr),
        `a new Worker's missing secret: ${JSON.stringify(fresh)}`,
      );
      assert(
        (await cf.deploy({ ...d, secretsFile })).code === 0,
        "refused with the secret given",
      );
      assert((await cf.deploy(d)).code === 0, "a kept secret refused");
      writeFileSync(
        instFile,
        JSON.stringify({
          ...inst,
          resources: { ...production, secrets: ["ONE", "TWO"] },
        }),
      );
      const added = await cf.deploy(d);
      assert(
        added.code === 1 &&
          /have not been set: TWO/.test(added.stderr) &&
          !/does not exist/.test(added.stderr),
        `an existing Worker's new secret: ${JSON.stringify(added)}`,
      );
    } finally {
      await cf.close();
    }
  },
);

await check(
  "lifecycle: githost's rules are kept on every run, R2's own default left alone, and the check's reading agrees",
  () => {
    const rules = () => {
      const b = stateOf(acmeState).r2["acme-packs"];
      assert(b !== undefined, "no acme-packs bucket");
      return b.lifecycle.map((r) => {
        const t =
          r.deleteObjectsTransition ?? r.abortMultipartUploadsTransition;
        const days = (t?.condition.maxAge ?? 0) / 86400;
        const prefix = r.conditions.prefix ?? "";
        return `${r.id}: ${r.abortMultipartUploadsTransition !== undefined ? "abort uploads" : "expire"} ${prefix !== "" ? prefix : "*"} after ${days} days`;
      });
    };
    const ours = [
      "expire-fetch-tmp: expire tmp/ after 1 days",
      "expire-ci-live: expire ci/live/ after 7 days",
      "abort-multipart: abort uploads * after 2 days",
      "expire-ci: expire ci/ after 90 days",
    ];
    eqSet(
      rules(),
      ["Default Multipart Abort Rule: abort uploads * after 7 days", ...ours],
      "rules",
    );
    const st = stateOf(acmeState);
    const b = st.r2["acme-packs"];
    assert(b !== undefined, "no acme-packs bucket");
    // What the check reads: every one of githost's rules is in force; R2's default alone isn't.
    for (const w of LIFECYCLE)
      assert(covered(b.lifecycle, w), `the check misses ${w.name}`);
    const [tmpRule, , abortRule] = LIFECYCLE;
    assert(
      tmpRule?.prefix === "tmp/" && abortRule?.action === "abort uploads",
      "LIFECYCLE's order",
    );
    const defaultOnly = b.lifecycle.filter((r) => r.id.startsWith("Default"));
    assert(
      !covered(defaultOnly, abortRule),
      "R2's 7-day default passed for githost's abort rule",
    );
    // An operator removes the abort rule and lengthens the tmp/ one: the next run puts both back.
    b.lifecycle = b.lifecycle
      .filter((r) => r.id !== "abort-multipart")
      .map((r) =>
        r.id === "expire-fetch-tmp"
          ? {
              ...r,
              deleteObjectsTransition: {
                condition: { type: "Age" as const, maxAge: 3 * 86400 },
              },
            }
          : r,
      );
    assert(
      !covered(b.lifecycle, tmpRule),
      "the check passed a 3-day tmp/ rule",
    );
    writeFileSync(acmeState, JSON.stringify(st));
    const r = selfhost("acme-lifecycle", acmeArgs);
    eqSet(
      r.created,
      ["R2 lifecycle expire-fetch-tmp", "R2 lifecycle abort-multipart"],
      "created",
    );
    eqSet(
      rules(),
      ["Default Multipart Abort Rule: abort uploads * after 7 days", ...ours],
      "rules",
    );
  },
);

await check("--new-claim: a new claim, nothing else new", () => {
  const r4 = selfhost("acme-claim", [...acmeArgs, "--new-claim"]);
  eqSet(r4.put, ["SETUP_TOKEN", "ADMIN_CLAIM", ...SIGNIN_PUT], "secrets set");
});

await check(
  "--rotate: replaces exactly the secrets named, and keeps the new values; refuses ones it can't make",
  () => {
    const folder = join(secretsFolder(acmeState), "githost-gateway.prod.env");
    const before = readEnvFile(folder);
    const r = selfhost("acme-rotate", [
      ...acmeArgs,
      "--rotate",
      "INTERNAL_SECRET",
      "--rotate",
      "JOB_TOKEN_KEYS",
    ]);
    eqSet(
      r.put,
      ["SETUP_TOKEN", "INTERNAL_SECRET", "JOB_TOKEN_KEYS", ...SIGNIN_PUT],
      "secrets set",
    );
    const after = readEnvFile(folder);
    assert(
      after.INTERNAL_SECRET !== before.INTERNAL_SECRET &&
        after.JOB_TOKEN_KEYS !== before.JOB_TOKEN_KEYS &&
        after.AUTH_SECRET === before.AUTH_SECRET,
      "the folder doesn't hold the rotated values, or lost another",
    );
    let refused = false;
    try {
      selfhost("acme-rotate-bad", [
        ...acmeArgs,
        "--rotate",
        "AUTH_GITHUB_CLIENT_SECRET",
      ]);
    } catch (e) {
      refused = /exited 1/.test((e as Error).message);
    }
    assert(refused, "--rotate of a provider's secret wasn't refused");
  },
);

await check(
  "R2 S3 credentials: one bucket-scoped token, its id and hash kept and given; reused on a rerun; --rotate makes a new one and deletes the old",
  () => {
    const folder = join(secretsFolder(acmeState), "githost-gateway.prod.env");
    const tokens = () =>
      (stateOf(acmeState).tokens ?? []).filter(
        (t) => t.name === "acme-packs-s3",
      );
    const [t] = tokens();
    assert(
      tokens().length === 1 && t !== undefined,
      "not one acme-packs-s3 token",
    );
    const policy = JSON.stringify(t.policies);
    assert(
      policy.includes("2efd5506f9c8494dacb1fa10a3e7d5b6") &&
        policy.includes(
          `com.cloudflare.edge.r2.bucket.${stateOf(acmeState).account.id}_default_acme-packs`,
        ) &&
        !policy.includes("com.cloudflare.api.account"),
      `the token isn't Bucket Item Write on acme-packs alone: ${policy}`,
    );
    const kept = readEnvFile(folder);
    assert(
      kept.R2_ACCESS_KEY_ID === t.id &&
        kept.R2_SECRET_ACCESS_KEY ===
          createHash("sha256").update(t.value).digest("hex"),
      "the folder doesn't hold the token's id and the SHA-256 of its value",
    );
    const gw = stateOf(acmeState).workers["acme-gateway"]?.secrets ?? [];
    assert(
      gw.includes("R2_ACCESS_KEY_ID") && gw.includes("R2_SECRET_ACCESS_KEY"),
      "the gateway lacks the R2 secrets",
    );
    const vars = instance().vars;
    assert(
      vars.R2_S3_ENDPOINT ===
        `https://${stateOf(acmeState).account.id}.r2.cloudflarestorage.com` &&
        vars.R2_BUCKET === "acme-packs",
      `R2 vars: ${vars.R2_S3_ENDPOINT ?? "none"}, ${vars.R2_BUCKET ?? "none"}`,
    );
    const again = selfhost("acme-s3-again", acmeArgs);
    assert(
      !again.created.some((c) => c.startsWith("API token")) &&
        tokens().length === 1,
      "a rerun made another token",
    );
    assert(
      !again.stdout.includes(t.value),
      "the token's value reached the output",
    );
    const r = selfhost("acme-s3-rotate", [
      ...acmeArgs,
      "--rotate",
      "R2_ACCESS_KEY_ID",
    ]);
    eqSet(
      r.put,
      [
        "SETUP_TOKEN",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        ...SIGNIN_PUT,
      ],
      "secrets set",
    );
    const [t2] = tokens();
    assert(
      tokens().length === 1 && t2 !== undefined && t2.id !== t.id,
      "--rotate didn't replace the token, or left the old one",
    );
    assert(
      readEnvFile(folder).R2_ACCESS_KEY_ID === t2.id,
      "the folder doesn't hold the new token's id",
    );
    assert(
      !r.stdout.includes(t2.value),
      "the token's value reached the output",
    );
  },
);

await check(
  "--rotate VAPID_KEYS: a new key pair, and a warning that devices must subscribe again",
  () => {
    const r = selfhost("acme-rotate-vapid", [
      ...acmeArgs,
      "--rotate",
      "VAPID_KEYS",
    ]);
    eqSet(r.put, ["SETUP_TOKEN", "VAPID_KEYS", ...SIGNIN_PUT], "secrets set");
    assert(
      /--rotate VAPID_KEYS: every device subscribed to push/.test(r.stdout),
      "no warning about subscribed devices",
    );
    const bad = join(dir, "bad-push.jsonc");
    writeFileSync(bad, JSON.stringify({ push: { subject: "http://x.test" } }));
    let refused = false;
    try {
      selfhost("bad-push", [
        "--host",
        "bad.example.com",
        "--config",
        bad,
        "--state",
        join(dir, "bad-push-state.json"),
      ]);
    } catch (e) {
      refused = /push\.subject "http:\/\/x\.test" must be/.test(
        (e as Error).message,
      );
    }
    assert(refused, "an http: push.subject wasn't refused");
  },
);

// 5. The secrets folder (scripts/selfhost/secrets.ts).
await check(
  "the secrets folder: every generated and given value, mode 600 in a 700 folder, never SETUP_TOKEN; refused inside the checkout",
  () => {
    const folder = secretsFolder(acmeState);
    const values = readEnvFile(join(folder, "githost-gateway.prod.env"));
    for (const k of [
      "INTERNAL_SECRET",
      "AUTH_SECRET",
      "JOB_TOKEN_KEYS",
      "ADMIN_CLAIM",
      "ACCEPTANCE_TOKEN",
      "VAPID_KEYS",
    ])
      assert(k in values, `${k} isn't kept`);
    assert(
      !Object.keys(values).some((k) =>
        /SETUP_TOKEN|CLIENT_(ID|SECRET)/.test(k),
      ),
      "the gateway's file keeps a run's token or a provider's credential",
    );
    assert(
      Object.values(values).every((v) => v !== ""),
      "an empty value was kept",
    );
    const mode = (p: string) => statSync(p).mode & 0o777;
    assert(
      mode(folder) === 0o700 &&
        mode(join(folder, "githost-gateway.prod.env")) === 0o600 &&
        mode(join(folder, "README.md")) === 0o600,
      `modes: ${mode(folder).toString(8)} ${mode(join(folder, "githost-gateway.prod.env")).toString(8)}`,
    );
    assert(
      /apart from the instance's backups/.test(
        readFileSync(join(folder, "README.md"), "utf8"),
      ),
      "the folder's README doesn't say to keep it apart from backups",
    );
    assert(
      inside(join(root, ".cloudflare/secrets"), root) &&
        inside(root, root) &&
        !inside(folder, root) &&
        !inside(`${root}-other`, root),
      "inside() misjudges the checkout",
    );
  },
);

await check(
  "secrets folder: the gateway's keys kept in its env file, private; the README a table of every file; no value printed",
  () => {
    const folder = secretsFolder(acmeState);
    assert((statSync(folder).mode & 0o777) === 0o700, "the folder isn't 700");
    const gwFile = join(folder, "githost-gateway.prod.env");
    assert((statSync(gwFile).mode & 0o777) === 0o600, "the env file isn't 600");
    const kept = readFileSync(gwFile, "utf8");
    for (const k of [
      "INTERNAL_SECRET",
      "AUTH_SECRET",
      "JOB_TOKEN_KEYS",
      "VAPID_KEYS",
      "ADMIN_CLAIM",
      "ACCEPTANCE_TOKEN",
    ])
      assert(new RegExp(`^${k}=.+$`, "m").test(kept), `${k} isn't kept`);
    assert(
      !/SETUP_TOKEN|CLIENT_(ID|SECRET)/.test(kept),
      "the gateway's file keeps a run's token or a provider's credential",
    );
    const readme = readFileSync(join(folder, "README.md"), "utf8");
    for (const f of readdirSync(folder).filter((n) => n !== "README.md"))
      assert(readme.includes(`| ${f} |`), `the README doesn't list ${f}`);
    const values = kept
      .split("\n")
      .map((l) => l.slice(l.indexOf("=") + 1))
      .filter((v) => v.length > 8);
    for (const f of readdirSync(dir).filter(
      (n) => n.endsWith(".out") || n.endsWith(".log.json"),
    ))
      for (const v of values)
        assert(
          !readFileSync(join(dir, f), "utf8").includes(v) ||
            /ADMIN_CLAIM/.test(
              kept.split("\n").find((l) => l.endsWith(v)) ?? "",
            ),
          `${f} carries a kept value`,
        );
  },
);

await check(
  "sign-in credentials: a clientId in the config is refused; one key of a pair fails, naming it and its file; a dry run reads a given folder and writes nothing to it",
  () => {
    const run = (name: string, cfg: object, folder?: string) => {
      const c = join(dir, `${name}.jsonc`);
      writeFileSync(c, JSON.stringify(cfg));
      try {
        selfhost(name, [
          "--host",
          `${name}.example.com`,
          "--config",
          c,
          "--state",
          join(dir, `${name}-state.json`),
          ...(folder !== undefined ? ["--secrets-dir", folder] : []),
        ]);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    const old = run("old-config", {
      signin: { github: { clientId: "Iv1.x" } },
    });
    assert(
      /signin\.github\.clientId: a client id is a secret/.test(old) &&
        /githost-auth\.prod\.env as GITHUB_CLIENT_ID/.test(old),
      `a clientId in the config: ${old}`,
    );
    const half = join(dir, "half-secrets");
    writeAuth(half, { GOOGLE_CLIENT_ID: "x.apps.example" });
    const e = run("half", {}, half);
    assert(
      /githost-auth\.prod\.env has GOOGLE_CLIENT_ID but not GOOGLE_CLIENT_SECRET/.test(
        e,
      ) && e.includes(join(half, "githost-auth.prod.env")),
      `half a pair: ${e}`,
    );
    const given = join(dir, "given-secrets");
    writeAuth(given, {
      GITHUB_CLIENT_ID: "Iv1.given",
      GITHUB_CLIENT_SECRET: fake(),
    });
    const before = readdirSync(given).join();
    const ok = run("given", {}, given);
    assert(ok === "", `a dry run with a given folder failed: ${ok}`);
    assert(
      readdirSync(given).join() === before &&
        !existsSync(join(given, "README.md")),
      "the dry run wrote to the folder it was given",
    );
    const out = readFileSync(join(dir, "given.log.json"), "utf8");
    assert(
      /AUTH_GITHUB_CLIENT_ID/.test(out) && !out.includes("Iv1.given"),
      "the given folder's GitHub credentials weren't read, or their value was logged",
    );
  },
);

await check(
  "staging: --env staging reads githost-auth.staging.env and keeps its keys in githost-gateway.staging.env, with its host; another environment's files for a host are refused; a profile on another account is refused before anything is made",
  () => {
    const state = join(dir, "staging-state.json");
    const folder = secretsFolder(state);
    writeAuth(folder, {
      GITHUB_CLIENT_ID: "Iv1.prod",
      GITHUB_CLIENT_SECRET: fake(),
    });
    const google = `${fake()}.apps.googleusercontent.com`;
    writeFileSync(
      join(folder, "githost-auth.staging.env"),
      `GOOGLE_CLIENT_ID=${google}\nGOOGLE_CLIENT_SECRET=${fake()}\n`,
      { mode: 0o600 },
    );
    const prodAuth = readFileSync(
      join(folder, "githost-auth.prod.env"),
      "utf8",
    );
    const args = (
      extra: string[],
      { st = state, host = "staging.example.com", env = "staging" } = {},
    ) => [
      "--host",
      host,
      "--prefix",
      "stg",
      "--acceptance",
      "--env",
      env,
      "--config",
      join(dir, "staging.jsonc"),
      "--state",
      st,
      ...extra,
    ];
    const r = selfhost("staging", args([]));
    assert(
      r.put.includes("AUTH_GOOGLE_CLIENT_ID") &&
        !r.put.some((k) => k.startsWith("AUTH_GITHUB_")),
      `staging's sign-in isn't its own file's (Google only): ${r.put.join(", ")}`,
    );
    const kept = readFileSync(
      join(folder, "githost-gateway.staging.env"),
      "utf8",
    );
    assert(
      /^HOST=staging\.example\.com$/m.test(kept) &&
        /^ACCEPTANCE_TOKEN=/m.test(kept) &&
        /^AUTH_SECRET=/m.test(kept),
      "staging's keys and host aren't in githost-gateway.staging.env",
    );
    assert(
      !existsSync(join(folder, "githost-gateway.prod.env")) &&
        readFileSync(join(folder, "githost-auth.prod.env"), "utf8") ===
          prodAuth,
      "a staging run wrote production's files",
    );
    assert(
      !r.stdout.includes(google) && !/0123456789abcdef0123/.test(r.stdout),
      "the run printed a client id or the whole account id",
    );
    assert(
      /through cf's profile githost/.test(r.stdout) &&
        /▸ Checks\n {2}a dry run deploys nothing to check; the real run ends with: node scripts\/selfhost\/check\.ts --host staging\.example\.com --env staging/.test(
          r.stdout,
        ),
      "the run doesn't name its profile, or doesn't end with the checks",
    );
    assert(
      /engine src-[0-9a-f]+: would build \(docker build --platform linux\/amd64 --provenance=false -f crates\/engine\/Dockerfile \.\) and push/.test(
        r.stdout,
      ) && !/ghcr/i.test(r.stdout),
      "the images aren't built with Docker into the account's registry",
    );
    const refused = (
      name: string,
      opts: { host?: string; env?: string },
      st?: object,
    ) => {
      const f = join(dir, `${name}-state.json`);
      if (st !== undefined)
        writeFileSync(
          f,
          JSON.stringify({
            account: {
              id: "0123456789abcdef0123456789abcdef",
              name: "Dry run",
            },
            d1: [],
            r2: {},
            queues: [],
            workers: {},
            ...st,
          }),
        );
      try {
        selfhost(name, args(["--secrets-dir", folder], { st: f, ...opts }));
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    const asProd = refused("staging-as-prod", { env: "prod" });
    assert(
      /staging\.example\.com's files are githost-\*\.staging\.env .*expects githost-auth\.prod\.env: pass --env staging/.test(
        asProd,
      ),
      `staging's host with prod's files: ${asProd}`,
    );
    const other = refused("staging-other-host", { host: "www.example.com" });
    assert(
      /githost-auth\.staging\.env and githost-gateway\.staging\.env are staging\.example\.com's .*not www\.example\.com's/.test(
        other,
      ),
      `another host with staging's files: ${other}`,
    );
    const foreign = refused(
      "staging-foreign",
      {},
      { otherZones: ["example.com"] },
    );
    assert(
      /cf's profile githost reaches no zone for staging\.example\.com/.test(
        foreign,
      ) && /`cf auth create githost`/.test(foreign),
      `a profile on another account: ${foreign}`,
    );
    assert(
      stateOf(join(dir, "staging-foreign-state.json")).d1.length === 0,
      "something was made before the refusal",
    );
  },
);

await check(
  "settings: defaults stay in the code, never saved; each instance has its own instance file",
  () => {
    const saved = readFileSync(acmeCfg, "utf8");
    assert(
      !/"images"|"acceptance": false/.test(saved),
      `defaults were saved into the instance's config:\n${saved}`,
    );
    const base = join(root, ".cloudflare/selfhost-dry-run");
    assert(
      existsSync(join(base, "code.acme.dev", "instance.json")) &&
        existsSync(join(base, "git.example.com", "instance.json")),
      `not one instance file per hostname: ${readdirSync(base).join(", ")}`,
    );
  },
);

// 6. Versions and required stops (scripts/selfhost/stops.ts), against this checkout's own history:
// the stop is HEAD~1, so HEAD is past it.
const rev = (r: string) =>
  execFileSync("git", ["-C", root, "rev-parse", r], {
    encoding: "utf8",
  }).trim();
const head = rev("HEAD");
const record = (stateFile: string, bucket: string): Deployed | null => {
  const raw =
    stateOf(stateFile).r2[bucket]?.objects?.["selfhost/deployed.json"];
  return raw !== undefined ? (JSON.parse(raw) as Deployed) : null;
};
const setRecord = (
  stateFile: string,
  bucket: string,
  value: Deployed | null,
) => {
  const st = stateOf(stateFile);
  const b = st.r2[bucket];
  if (b === undefined) throw new Error(`${stateFile}: no R2 bucket ${bucket}`);
  const objects = (b.objects ??= {});
  if (value !== null) objects["selfhost/deployed.json"] = JSON.stringify(value);
  else delete objects["selfhost/deployed.json"];
  writeFileSync(stateFile, JSON.stringify(st));
};
await check(
  "version: every run records what it deployed in the instance's bucket, after deploying",
  () => {
    const m = record(join(dir, "main-state.json"), "githost-packs");
    assert(
      m?.commit === head && (m.version === head || /^v\d/.test(m.version)),
      `main's record: ${JSON.stringify(m)}`,
    );
    const a = record(acmeState, "acme-packs");
    assert(a?.commit === head, `acme's record: ${JSON.stringify(a)}`);
    const put = r1.log.findIndex(
      (l) =>
        l.effect === "write" &&
        l.args.some((x) => /objects\/selfhost(%2F|\/)deployed\.json/.test(x)),
    );
    const lastDeploy = r1.log.findLastIndex((l) => l.effect === "deploy");
    assert(
      put > lastDeploy,
      `the record was written before the deploy (${put}, ${lastDeploy})`,
    );
  },
);

await check(
  "reserved logins: refuses to deploy over accounts that hold one, naming them; --accept-reserved deploys",
  () => {
    const seed = (accounts: { login: string; type: string }[]) => {
      const db = new DatabaseSync(d1File(acmeState, "acme-accounts"));
      db.exec(
        "CREATE TABLE IF NOT EXISTS accounts (login TEXT, login_lc TEXT, type TEXT); DELETE FROM accounts",
      );
      // A directory made in the D1 epoch, as every one this release deploys over is (epoch.ts).
      db.exec(
        "CREATE TABLE IF NOT EXISTS instance_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL); " +
          "INSERT OR IGNORE INTO instance_meta (k, v) VALUES ('storage_epoch', 'd1')",
      );
      const ins = db.prepare(
        "INSERT INTO accounts (login, login_lc, type) VALUES (?, ?, ?)",
      );
      for (const a of accounts) ins.run(a.login, a.login.toLowerCase(), a.type);
      db.close();
    };
    // `mcp` became reserved after accounts could take it: one that did, beside one that's fine.
    seed([
      { login: "Mcp", type: "Organization" },
      { login: "alice", type: "User" },
    ]);
    let refused: string | null = null;
    try {
      selfhost("reserved", acmeArgs);
    } catch (e) {
      refused = (e as Error).message;
    }
    assert(
      refused !== null &&
        /reserves a login an account here already holds: Mcp \(an organization\)/.test(
          refused,
        ) &&
        !/alice/.test(refused) &&
        /answer 404/.test(refused) &&
        /--accept-reserved/.test(refused),
      `not refused, or not said plainly: ${refused}`,
    );
    const accepted = selfhost("reserved-accepted", [
      ...acmeArgs,
      "--accept-reserved",
    ]);
    assert(
      /--accept-reserved: this release reserves/.test(accepted.stdout) &&
        accepted.log.some((l) => l.effect === "deploy"),
      "--accept-reserved didn't deploy, or didn't say what it accepted",
    );
    seed([{ login: "alice", type: "User" }]);
    const clean = selfhost("reserved-none", acmeArgs);
    assert(
      !/reserves/.test(clean.stdout),
      "warned with no reserved login held",
    );
    seed([]);
  },
);

await check(
  "the storage epoch: a directory from before the D1 epoch is refused before anything is built or deployed; one marked 'd1' deploys",
  () => {
    // The dry run's D1 is a real SQLite file per database (dry-api.ts): set its epoch there.
    const sql = new DatabaseSync(d1File(acmeState, "acme-accounts"));
    const had = sql
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('accounts', 'instance_meta')",
      )
      .all()
      .map((r) => String(r.name));
    sql.exec("CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS instance_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
    );
    const kept = sql
      .prepare("SELECT v FROM instance_meta WHERE k = 'storage_epoch'")
      .all()
      .map((r) => String(r.v));
    sql.exec("DELETE FROM instance_meta WHERE k = 'storage_epoch'");
    let refused: string | null = null;
    let r: ReturnType<typeof selfhost> | undefined;
    try {
      r = selfhost("epoch-before", acmeArgs);
    } catch (e) {
      refused = (e as Error).message;
    }
    sql.exec("INSERT INTO instance_meta (k, v) VALUES ('storage_epoch', 'd1')");
    try {
      assert(
        r === undefined &&
          refused !== null &&
          /no upgrade in place/.test(refused) &&
          /pnpm backup/.test(refused) &&
          /Nothing was built, applied or deployed/.test(refused),
        `not refused, or not said plainly: ${refused}`,
      );
      const ok = selfhost("epoch-d1", acmeArgs);
      assert(
        ok.log.some((l) => l.effect === "deploy"),
        "a directory in the D1 epoch wasn't deployed",
      );
    } finally {
      // Leave the database as the earlier checks made it.
      sql.exec("DELETE FROM instance_meta WHERE k = 'storage_epoch'");
      for (const v of kept)
        sql
          .prepare(
            "INSERT INTO instance_meta (k, v) VALUES ('storage_epoch', ?)",
          )
          .run(v);
      if (!had.includes("instance_meta")) sql.exec("DROP TABLE instance_meta");
      if (!had.includes("accounts")) sql.exec("DROP TABLE accounts");
      sql.close();
    }
  },
);

await check(
  "required stops: refuses to skip one, says how; passes a new instance, one at the stop, and --deployed",
  () => {
    const stops = { GITHOST_SELFHOST_STOPS: rev("HEAD~1") };
    const refused = (name: string, args = acmeArgs) => {
      try {
        selfhost(name, args, stops);
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    };
    // An instance that runs a version before the stop.
    setRecord(acmeState, "acme-packs", {
      version: rev("HEAD~2"),
      commit: rev("HEAD~2"),
    });
    const before = refused("stop-before");
    assert(
      before !== null &&
        /required stop/.test(before) &&
        /git checkout/.test(before),
      `skipping a stop wasn't refused: ${before}`,
    );
    assert(
      record(acmeState, "acme-packs")!.commit === rev("HEAD~2"),
      "a refused run changed the record",
    );
    // An existing instance with no record (deployed before records): refused, unless told.
    setRecord(acmeState, "acme-packs", null);
    const none = refused("stop-unrecorded");
    assert(
      none !== null && /no record/.test(none) && /--deployed/.test(none),
      `an unrecorded instance wasn't refused: ${none}`,
    );
    const told = selfhost(
      "stop-told",
      [...acmeArgs, "--deployed", rev("HEAD~1")],
      stops,
    );
    assert(
      record(acmeState, "acme-packs")!.commit === head,
      "--deployed: not recorded",
    );
    assert(/over /.test(told.stdout), "--deployed: no version line");
    // At the stop: passes.
    setRecord(acmeState, "acme-packs", {
      version: rev("HEAD~1"),
      commit: rev("HEAD~1"),
    });
    selfhost("stop-at", acmeArgs, stops);
    // A new instance passes whatever it deploys.
    writeFileSync(join(dir, "fresh.jsonc"), JSON.stringify({}));
    selfhost(
      "stop-new",
      [
        "--host",
        "new.example.com",
        "--prefix",
        "fresh",
        "--config",
        join(dir, "fresh.jsonc"),
        "--state",
        join(dir, "fresh-state.json"),
      ],
      stops,
    );
    assert(
      record(join(dir, "fresh-state.json"), "fresh-packs")?.commit === head,
      "the new instance wasn't recorded",
    );
  },
);

/** A child of HEAD (an object, no ref): an instance running something newer than this checkout. */
const childOfHead = (msg: string) =>
  execFileSync(
    "git",
    [
      "-C",
      root,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit-tree",
      `${head}^{tree}`,
      "-p",
      head,
      "-m",
      msg,
    ],
    { encoding: "utf8" },
  ).trim();

await check(
  "required stops, down: refuses to go back across a contract, says restore instead; allows a rollback on one side of it",
  () => {
    const child = childOfHead("newer");
    const refusedWith = (name: string, stops: string) => {
      try {
        selfhost(name, acmeArgs, { GITHOST_SELFHOST_STOPS: stops });
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    };
    // The contract is the child: HEAD is before it.
    setRecord(acmeState, "acme-packs", { version: "v9.9.9", commit: child });
    const down = refusedWith("down-contract", `${rev("HEAD~1")}:${child}`);
    assert(
      down !== null &&
        /restore from a point in time/.test(down) &&
        /can't roll back/.test(down),
      `going back across the contract wasn't refused: ${down}`,
    );
    assert(
      record(acmeState, "acme-packs")!.commit === child,
      "a refused run changed the record",
    );
    // No contract tag in this checkout yet: anything past the stop counts as past it.
    const fallback = refusedWith("down-untagged", `${head}:v99.0.0`);
    assert(
      fallback !== null && /restore from a point in time/.test(fallback),
      `going back to the stop wasn't refused: ${fallback}`,
    );
    // Both on the far side of the contract: an ordinary one-release rollback.
    assert(
      refusedWith("down-same-side", `${rev("HEAD~2")}:${rev("HEAD~1")}`) ===
        null,
      "a rollback past the contract on both sides was refused",
    );
    // A record naming a commit this checkout doesn't have: fetch first.
    setRecord(acmeState, "acme-packs", {
      version: "f".repeat(40),
      commit: "f".repeat(40),
    });
    const unknown = refusedWith("down-unknown", rev("HEAD~1"));
    assert(
      unknown !== null && /git fetch --tags/.test(unknown),
      `an unknown running commit wasn't refused: ${unknown}`,
    );
    setRecord(acmeState, "acme-packs", { version: head, commit: head });
  },
);

await check(
  "rollback floor: the record carries the latest contract; an older checkout that doesn't list it still refuses to go below it",
  () => {
    const child = childOfHead("newer contract");
    const run = (name: string, stops: string) => {
      try {
        selfhost(name, acmeArgs, { GITHOST_SELFHOST_STOPS: stops });
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    };
    // Recorded: a run past a contract records it as the floor.
    setRecord(acmeState, "acme-packs", { version: head, commit: head });
    assert(
      run("floor-record", `${rev("HEAD~2")}:${rev("HEAD~1")}`) === null,
      "a run at the far side of a contract was refused",
    );
    assert(
      record(acmeState, "acme-packs")!.floor?.commit === rev("HEAD~1"),
      `floor not recorded: ${JSON.stringify(record(acmeState, "acme-packs")!.floor)}`,
    );
    // Kept: a checkout that lists no contract keeps the floor a newer release wrote.
    assert(
      run("floor-keep", rev("HEAD~2")) === null,
      "a run above the floor was refused",
    );
    assert(
      record(acmeState, "acme-packs")!.floor?.commit === rev("HEAD~1"),
      "a checkout that lists fewer contracts dropped the floor",
    );
    // Refused: the instance runs a newer release whose contract (the child) this checkout doesn't list.
    setRecord(acmeState, "acme-packs", {
      version: "v9.9.9",
      commit: child,
      floor: { version: "v9.9.9", commit: child },
    });
    const below = run("floor-below", rev("HEAD~2"));
    assert(
      below !== null &&
        /before v9\.9\.9/.test(below) &&
        /restore from a point in time/.test(below),
      `going below the recorded floor wasn't refused: ${below}`,
    );
    assert(
      record(acmeState, "acme-packs")!.commit === child,
      "a refused run changed the record",
    );
    // A floor this checkout can't resolve: fetch first.
    setRecord(acmeState, "acme-packs", {
      version: head,
      commit: head,
      floor: { version: "v9.9.9", commit: "e".repeat(40) },
    });
    const unknown = run("floor-unknown", rev("HEAD~2"));
    assert(
      unknown !== null && /git fetch --tags/.test(unknown),
      `an unknown floor wasn't refused: ${unknown}`,
    );
    setRecord(acmeState, "acme-packs", { version: head, commit: head });
  },
);

await check(
  "unused resources: listed after a release drops them, carried until pruned; --prune needs --yes, deletes exactly those",
  () => {
    const withLegacy = resourcesFile("with-legacy", {
      ...production,
      d1: [
        ...production.d1,
        {
          binding: "DB_LEGACY",
          name: "githost-legacy",
          migrationsDir: "migrations/d1-legacy",
        },
      ],
      queues: {
        ...production.queues,
        producers: [
          ...production.queues.producers,
          { binding: "LEGACY_Q", queue: "githost-legacy-q" },
        ],
      },
    });
    const st = join(dir, "shrink-state.json");
    const base = [
      "--host",
      "shrink.example.com",
      "--prefix",
      "shrink",
      "--config",
      join(dir, "shrink.jsonc"),
      "--state",
      st,
    ];
    selfhost("shrink-1", [...base, "--resources", withLegacy]);
    assert(
      stateOf(st).d1.some((d) => d.name === "shrink-legacy") &&
        stateOf(st).queues.includes("shrink-legacy-q"),
      "the legacy resources weren't created",
    );
    const listed = (r: DryRun) =>
      /No longer used by this release: shrink-legacy \(D1\), shrink-legacy-q \(queue\)\./.test(
        r.stdout,
      ) && /--prune/.test(r.stdout);
    const r2 = selfhost("shrink-2", base);
    assert(
      listed(r2),
      `not listed after the release dropped them:\n${r2.stdout.split("\n").slice(-8).join("\n")}`,
    );
    assert(
      r2.log.every((l) => l.effect !== "delete"),
      "deleted without --prune",
    );
    assert(
      listed(selfhost("shrink-3", base)),
      "not listed again on the next run",
    );
    let refused: string | null = null;
    try {
      selfhost("shrink-noyes", [...base, "--prune"]);
    } catch (e) {
      refused = (e as Error).message;
    }
    assert(
      refused !== null &&
        /--yes/.test(refused) &&
        stateOf(st).d1.some((d) => d.name === "shrink-legacy"),
      `--prune without --yes: ${refused}`,
    );
    const legacyUuid = stateOf(st).d1.find(
      (d) => d.name === "shrink-legacy",
    )?.uuid;
    const r5 = selfhost("shrink-prune", [...base, "--prune", "--yes"]);
    const deleted = r5.log
      .filter((l) => l.effect === "delete")
      .map((l) => l.args.join(" "));
    assert(
      deleted.length === 2 &&
        deleted.some((d) => d.endsWith(`/d1/database/${String(legacyUuid)}`)) &&
        deleted.some((d) => /\/queues\/[0-9a-f]{32}$/.test(d)),
      `deleted: ${deleted.join(", ")}`,
    );
    assert(
      !stateOf(st).d1.some((d) => d.name === "shrink-legacy") &&
        !stateOf(st).queues.includes("shrink-legacy-q") &&
        stateOf(st).queues.includes("shrink-events"),
      "pruned the wrong things",
    );
    assert(
      !/No longer used/.test(selfhost("shrink-after", base).stdout),
      "still listed after pruning",
    );
    // A record from before records listed resources: the wrangler template at its commit stands in
    // (scripts/selfhost/prune.ts LEGACY_TEMPLATE).
    const git = gitIn(root);
    const old = git(
      "log",
      "-1",
      "--format=%H",
      "--diff-filter=AM",
      "HEAD",
      "--",
      LEGACY_TEMPLATE,
    )?.trim();
    assert(old !== undefined && old !== "", `no commit has ${LEGACY_TEMPLATE}`);
    const oldText = git("show", `${old}:${LEGACY_TEMPLATE}`);
    assert(oldText !== null, `${LEGACY_TEMPLATE} at ${old}`);
    const oldQueues = (
      parseJsonc<{ queues?: { producers?: { queue: string }[] } }>(oldText)
        .queues?.producers ?? []
    ).map((q) => q.queue);
    const gone = production.queues.producers
      .map((q) => q.queue)
      .find((q) => oldQueues.includes(q) && !/dead|dlq/.test(q));
    assert(gone !== undefined, "no queue in both the old template and now");
    const less = resourcesFile("less", {
      ...production,
      queues: {
        producers: production.queues.producers.filter((q) => q.queue !== gone),
        consumers: production.queues.consumers.filter(
          (q) => q.queue !== gone && q.deadLetterQueue !== gone,
        ),
      },
    });
    setRecord(st, "shrink-packs", { version: old, commit: old });
    const r7 = selfhost("shrink-old-record", [...base, "--resources", less], {
      GITHOST_SELFHOST_STOPS: old,
    });
    assert(
      new RegExp(
        `No longer used by this release: [^\\n]*shrink-${gone.replace(/^githost-/, "")} \\(queue\\)`,
      ).test(r7.stdout),
      `old record: ${r7.stdout.split("\n").slice(-6).join("\n")}`,
    );
  },
);

// 7. The preflight (scripts/selfhost/preflight.ts): what would stop a run partway is said before
// anything is built or created.
/** A dry run expected to stop: its output (stdout and stderr), or a throw if it didn't stop. */
const refusedRun = (name: string, args: string[]): string => {
  try {
    selfhost(name, args);
  } catch {
    return readFileSync(join(dir, `${name}.out`), "utf8");
  }
  throw new Error(`${name}: not refused`);
};
/** A fresh pretend account with `extra` (R2 off, DNS) seeded. */
const seedState = (file: string, extra: Partial<DryState>) =>
  writeFileSync(
    file,
    JSON.stringify({
      account: { id: "0123456789abcdef0123456789abcdef", name: "Dry run" },
      d1: [],
      r2: {},
      queues: [],
      workers: {},
      ...extra,
    } satisfies DryState),
  );
const stagingArgs = (state: string) => [
  "--host",
  "staging.githost.ai",
  "--prefix",
  "staging",
  "--config",
  join(dir, `${state}.jsonc`),
  "--state",
  join(dir, `${state}.json`),
];
await check(
  "preflight: refuses an account without R2 and a hostname with a DNS record, together, before building or creating anything",
  () => {
    const st = join(dir, "preflight-state.json");
    seedState(st, {
      r2Disabled: true,
      dns: {
        records: { "staging.githost.ai": ["A 192.0.2.7"] },
        zones: {
          "githost.ai": ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
        },
      },
    });
    const out = refusedRun("preflight-refused", stagingArgs("preflight-state"));
    assert(
      /✗ R2 isn't enabled on account/.test(out) &&
        /Storage & databases › R2 › Overview/.test(out),
      `R2 not refused, or not said where to enable it:\n${out}`,
    );
    assert(
      /✗ staging\.githost\.ai already has a DNS record \(A 192\.0\.2\.7\)/.test(
        out,
      ) &&
        /delete it \(Cloudflare dashboard › githost\.ai › DNS › Records\)/.test(
          out,
        ) &&
        /--host/.test(out),
      `the DNS record not refused, or not said what to do:\n${out}`,
    );
    assert(
      /Nothing was built or created/.test(out) && !/▸ Building|▸ D1/.test(out),
      `went past the preflight:\n${out}`,
    );
    const after = stateOf(st);
    assert(
      after.d1.length === 0 &&
        Object.keys(after.r2).length === 0 &&
        after.queues.length === 0 &&
        Object.keys(after.workers).length === 0,
      "a refused run created something",
    );
  },
);

await check(
  "preflight: warns when the zone isn't on Cloudflare's nameservers; passes a wildcard; after a deploy the record is the instance's",
  () => {
    const st = join(dir, "preflight-warn.json");
    seedState(st, {
      dns: {
        records: { "*.githost.ai": ["A 192.0.2.8"] },
        zones: {
          "githost.ai": ["ns1.registrar.example", "ns2.registrar.example"],
        },
      },
    });
    const r = selfhost("preflight-warn", stagingArgs("preflight-warn"));
    assert(
      /⚠ githost\.ai's nameservers \(ns1\.registrar\.example, ns2\.registrar\.example\) aren't Cloudflare's/.test(
        r.stdout,
      ) && /partial \(CNAME\) setup/.test(r.stdout),
      `no nameserver warning:\n${r.stdout}`,
    );
    assert(
      /staging\.githost\.ai has no DNS record of its own yet \(a wildcard answers for it\)/.test(
        r.stdout,
      ) && r.log.some((l) => l.effect === "deploy"),
      `the wildcard was taken for a record, or nothing deployed:\n${r.stdout}`,
    );
    assert(
      (stateOf(st).dns?.records?.["staging.githost.ai"] ?? []).length > 0,
      "the deploy's custom domain made no DNS record",
    );
    // The rerun: the hostname now has a record, the instance's own, so it isn't checked.
    const again = selfhost("preflight-rerun", stagingArgs("preflight-warn"));
    assert(
      !/DNS record|nameservers/.test(again.stdout),
      `the rerun checked the hostname again:\n${again.stdout}`,
    );
  },
);

await check(
  "preflight, the checkout: a real deploy refuses uncommitted changes to tracked files, not ignored ones; warns off a release",
  () => {
    const repo = join(dir, "checkout");
    const g = gitIn(repo);
    execFileSync("git", ["init", "-q", repo]);
    const commit = (msg: string) =>
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-qam",
        msg,
      ]);
    writeFileSync(join(repo, ".gitignore"), "/githost.*.jsonc\n");
    writeFileSync(join(repo, "a.ts"), "1\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    commit("one");
    execFileSync("git", ["-C", repo, "tag", "v0.1.0"]);
    const of = (dryRun: boolean) => checkCheckout(g, { dryRun });
    const level = (f: Finding[], l: Finding["level"]) =>
      f.filter((x) => x.level === l);
    // On the release, clean, with an ignored file: nothing to say but the release.
    writeFileSync(join(repo, "githost.staging.jsonc"), "{}\n");
    writeFileSync(join(repo, "scratch.txt"), "untracked\n");
    let f = of(false);
    assert(
      level(f, "refuse").length === 0 && level(f, "warn").length === 0,
      `a clean release checkout: ${JSON.stringify(f)}`,
    );
    // A tracked file changed: refused, naming it and the fix; a dry run only warns.
    writeFileSync(join(repo, "a.ts"), "2\n");
    f = of(false);
    const [refusal] = level(f, "refuse");
    assert(
      refusal !== undefined &&
        /uncommitted changes to tracked files: a\.ts\./.test(refusal.message) &&
        /Commit them/.test(refusal.message) &&
        /git stash/.test(refusal.message),
      `a dirty checkout not refused, or not said how: ${JSON.stringify(f)}`,
    );
    f = of(true);
    assert(
      level(f, "refuse").length === 0 &&
        level(f, "warn").some((x) => /a real deploy refuses/.test(x.message)),
      `the dry run: ${JSON.stringify(f)}`,
    );
    // Staged changes count too.
    execFileSync("git", ["-C", repo, "add", "a.ts"]);
    assert(
      level(of(false), "refuse").length === 1,
      "a staged change not refused",
    );
    // Off a release: warned, naming the newest.
    commit("two");
    execFileSync("git", ["-C", repo, "tag", "v0.2.0", "HEAD~1"]);
    f = of(false);
    assert(
      level(f, "refuse").length === 0 &&
        level(f, "warn").some(
          (x) =>
            /isn't a release/.test(x.message) &&
            /git checkout v0\.2\.0/.test(x.message),
        ),
      `off a release: ${JSON.stringify(f)}`,
    );
  },
);

await check(
  "preflight, DNS: a lookup that fails warns, and nothing is checked after a first deploy",
  async () => {
    const failing: Lookup = {
      records: () =>
        Promise.reject(
          Object.assign(new Error("timeout"), { code: "ETIMEOUT" }),
        ),
      nameservers: () =>
        Promise.reject(
          Object.assign(new Error("timeout"), { code: "ETIMEOUT" }),
        ),
    };
    const f = await checkHostname("staging.githost.ai", failing, {
      first: true,
    });
    assert(
      f.length === 2 &&
        f.every((x) => x.level === "warn" && /ETIMEOUT/.test(x.message)),
      `a failing lookup: ${JSON.stringify(f)}`,
    );
    assert(
      (await checkHostname("staging.githost.ai", failing, { first: false }))
        .length === 0,
      "checked after a first deploy",
    );
    const none: Lookup = {
      records: async () => [],
      nameservers: async () => undefined,
    };
    const z = await checkHostname("staging.githost.ai", none, { first: true });
    assert(
      z.some((x) => x.level === "warn" && /found no DNS zone/.test(x.message)),
      `no zone: ${JSON.stringify(z)}`,
    );
  },
);

// 8. The post-deploy sync outlasting its token (scripts/selfhost/migrate.ts).
await check(
  "sync: pages until pending 0; stops, saying rerun, when the token runs out or is refused; waits out a blip",
  async () => {
    // A route that needs `pages` calls; `script` overrides answers by call number (1-based).
    const route = (
      pages: number,
      script: Record<number, string | number> = {},
    ): Route => {
      let calls = 0;
      const f: MigrateFetch = async () => {
        calls++;
        const s = script[calls];
        if (s === "down")
          throw Object.assign(new Error("fetch failed"), {
            cause: { code: "ECONNREFUSED" },
          });
        if (typeof s === "number")
          return {
            ok: false,
            status: s,
            text: async () => "not found",
          };
        const left = Math.max(0, pages - calls);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({ accounts: { pending: left }, pending: left }),
        };
      };
      return Object.assign(f, { calls: () => calls });
    };
    let clock = 0;
    const now = () => clock;
    const sleep = async (ms: number) => void (clock += ms);
    const tick =
      (f: Route, ms: number): MigrateFetch =>
      async (...a) => ((clock += ms), f(...a));
    // Done in many pages.
    let f = route(400);
    const done = await migrate("https://h", "t", {
      expiresAt: 30 * 60_000,
      fetch: f,
      now,
      sleep,
    });
    assert(
      f.calls() === 400 && done.some(([k]) => k === "accounts"),
      `pages: ${f.calls()}`,
    );
    // A backfill longer than the token: 10 s a page, 30 minutes of token, 10,000 pages.
    clock = 0;
    f = route(10_000);
    let e: unknown = await migrate("https://h", "t", {
      expiresAt: 30 * 60_000,
      fetch: tick(f, 10_000),
      now,
      sleep,
    }).catch((x: unknown) => x);
    assert(
      e instanceof StillFilling &&
        /still filling its indexes/.test(e.message) &&
        /rerun `pnpm selfhost` to continue/.test(e.message),
      `token expiry: ${e instanceof Error ? e.message : String(e)}`,
    );
    assert(
      f.calls() < 180 && e.pending! > 0,
      `it kept calling past the token (${f.calls()} calls, pending ${e.pending})`,
    );
    // The route refuses the token after progress (expired early, or a newer run replaced it).
    clock = 0;
    f = route(50, { 7: 404 });
    e = await migrate("https://h", "t", {
      expiresAt: 30 * 60_000,
      fetch: f,
      now,
      sleep,
    }).catch((x: unknown) => x);
    assert(
      e instanceof StillFilling && e.pending === 44,
      `404 after progress: ${e instanceof Error ? e.message : String(e)}`,
    );
    // Before the first page, 404 and unreachable are the deploy settling: wait, then carry on.
    clock = 0;
    f = route(3, { 1: "down", 2: 404, 3: 404 });
    await migrate("https://h", "t", {
      expiresAt: 30 * 60_000,
      fetch: f,
      now,
      sleep,
    });
    // A blip late in a long sync doesn't fail it: the wait counts from the last good page.
    clock = 0;
    f = route(200, { 150: "down", 151: 502 });
    await migrate("https://h", "t", {
      expiresAt: 60 * 60_000,
      fetch: tick(f, 5_000),
      now,
      sleep,
    });
    // A host that never answers fails plainly, not as "still filling".
    clock = 0;
    e = await migrate("https://h", "t", {
      expiresAt: 30 * 60_000,
      fetch: route(
        3,
        Object.fromEntries(
          Array.from({ length: 100 }, (_, i): [number, string] => [
            i + 1,
            "down",
          ]),
        ),
      ),
      now,
      sleep,
    }).catch((x: unknown) => x);
    assert(
      e instanceof Error &&
        !(e instanceof StillFilling) &&
        /for 5 minutes/.test(e.message),
      `never answering: ${e instanceof Error ? e.message : String(e)}`,
    );
  },
);

await check(
  "sync, end to end: a first run whose token runs out prints the claim, exits 1, records the deploy; the rerun finishes",
  () => {
    const args = [
      "--host",
      "big.example.com",
      "--prefix",
      "big",
      "--acceptance",
      "--config",
      join(dir, "big.jsonc"),
      "--state",
      join(dir, "big-state.json"),
    ];
    let out: string | null = null;
    try {
      selfhost("big-first", args, { GITHOST_SELFHOST_DRY_SYNC: "50,5" });
    } catch (x) {
      out = (x as Error).message;
    }
    assert(
      out !== null && /exited 1/.test(out),
      "a run that didn't finish the sync didn't exit 1",
    );
    assert(
      /still filling its indexes/.test(out) &&
        /rerun `pnpm selfhost`/.test(out),
      `no rerun message: ${out}`,
    );
    assert(
      /signin\/claim\?code=/.test(out) && /ACCEPTANCE_TOKEN/.test(out),
      "the claim link and acceptance token weren't printed",
    );
    assert(!/Dry run complete/.test(out), "reported complete");
    // What's deployed is recorded even so: the rerun's checks need it (without it, a version past a
    // required stop would refuse its own rerun as an unrecorded instance).
    assert(
      record(join(dir, "big-state.json"), "big-packs")?.commit === head,
      "the deploy wasn't recorded",
    );
    const r = selfhost("big-rerun", args, { GITHOST_SELFHOST_DRY_SYNC: "3" });
    eqSet(r.put, ["SETUP_TOKEN"], "the rerun's secrets");
    assert(
      /every store migrated and filled/.test(r.stdout),
      "the rerun didn't finish the sync",
    );
    assert(
      record(join(dir, "big-state.json"), "big-packs")?.commit === head,
      "the rerun didn't record",
    );
  },
);

await check(
  "the instance config keeps what it was given, and other projects' keys",
  () => {
    const cfg = parseJsonc<InstanceConfig>(readFileSync(acmeCfg, "utf8"));
    assert(
      cfg.host === "code.acme.dev" &&
        cfg.prefix === "acme" &&
        cfg.acceptance === true,
      JSON.stringify(cfg),
    );
    // The dry run's account is pretend: saved, it would stop the real run that follows.
    assert(
      !("accountId" in cfg),
      `the dry run saved its pretend account: ${cfg.accountId}`,
    );
    assert(
      cfg.signin.oidc.name === "Okta" && cfg.rateLimitNamespace === "4242",
      "settings lost",
    );
  },
);

// Images.
const gatewayPath = (p: string) =>
  join("apps/gateway", p).replace(/^\.\.\/\.\.\//, "");
await check(
  "image tags: every Dockerfile input is hashed; a change to one changes the tag",
  () => {
    for (const img of production.containers) {
      const df = gatewayPath(img.dockerfile);
      const inputs = dockerfileInputs(df);
      for (const p of ["Cargo.toml", "Cargo.lock", "crates", df])
        assert(
          inputs.includes(p),
          `${df}: ${p} not among inputs [${inputs.join(",")}]`,
        );
      assert(/^src-[0-9a-f]{24}$/.test(imageTag(df)), `tag ${imageTag(df)}`);
    }
    // A scratch repository: COPY sources are inputs, --from copies aren't, COPY . is refused.
    const g = join(dir, "repo");
    execFileSync("git", ["init", "-q", g]);
    const w = (p: string, s: string) => writeFileSync(join(g, p), s);
    w(
      "Dockerfile",
      "FROM x AS b\nCOPY a.txt \\\n  b.txt /src/\nCOPY --from=b /out /out\nRUN true\n",
    );
    w("a.txt", "1");
    w("b.txt", "1");
    const commit = () =>
      execFileSync("git", [
        "-C",
        g,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-qam",
        "c",
      ]);
    execFileSync("git", ["-C", g, "add", "."]);
    commit();
    eqSet(
      dockerfileInputs("Dockerfile", g),
      ["Dockerfile", "a.txt", "b.txt"],
      "inputs",
    );
    const before = imageTag("Dockerfile", g);
    w("b.txt", "2");
    commit();
    assert(
      imageTag("Dockerfile", g) !== before,
      "changing a COPYed file kept the tag",
    );
    const t = imageTag("Dockerfile", g);
    w("c.txt", "unrelated");
    execFileSync("git", ["-C", g, "add", "."]);
    commit();
    assert(
      imageTag("Dockerfile", g) === t,
      "an unrelated file changed the tag",
    );
    w("Dockerfile", "FROM x\nCOPY . /src\n");
    let threw = false;
    try {
      dockerfileInputs("Dockerfile", g);
    } catch {
      threw = true;
    }
    assert(threw, "COPY . wasn't refused");
  },
);

await check(
  "the images workflow builds every image the gateway's resources name, for linux/amd64, into the account's registry under images.ts's tag",
  () => {
    const wf = readFileSync(join(root, ".github/workflows/images.yml"), "utf8");
    for (const img of production.containers) {
      const df = img.dockerfile.replace(/^\.\.\/\.\.\//, "");
      assert(
        wf.includes(`key: ${img.key}`) && wf.includes(`dockerfile: ${df}`),
        `images.yml doesn't build ${img.key} (${df})`,
      );
    }
    assert(
      wf.includes("node scripts/selfhost/images.ts tag") &&
        wf.includes(
          "registry.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/githost-${{ matrix.key }}:${src}",
        ),
      "images.yml doesn't push to the account's registry under images.ts's tag",
    );
    assert(
      /platforms:\s*linux\/amd64/.test(wf) &&
        /provenance:\s*false/.test(wf) &&
        !/ghcr/i.test(wf),
      "images.yml doesn't build one plain linux/amd64 manifest, or names GHCR",
    );
  },
);

// The dry runs' instance files, and the web UI built for an instance: serve's next build replaces
// it (its stamp is gone with the output it described), but nothing should leave a deploy's build lying about.
rmSync(join(root, ".cloudflare/selfhost-dry-run"), {
  recursive: true,
  force: true,
});
if (existsSync(join(root, "apps/web/.cloudflare/output")))
  rmSync(join(root, "apps/web/.cloudflare/output"), {
    recursive: true,
    force: true,
  });
if (failures === 0) rmSync(dir, { recursive: true, force: true });
console.log(
  `\nselfhost: ${failures > 0 ? `${failures} failed (logs in ${dir})` : "all passed"} in ${((Date.now() - t0) / 1000).toFixed(0)} s`,
);
process.exit(failures > 0 ? 1 : 0);
