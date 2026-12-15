#!/usr/bin/env node
// The gate's proof of `pnpm selfhost`, short of a Cloudflare account: dry runs against the
// recording wrangler stand-in and the stand-in registries, with `wrangler deploy --dry-run` checking
// every generated config.
//
// 1. main's own template, on a fresh pretend account: everything is created, both Workers deploy
//    in first-run order, and wrangler accepts the generated configs.
// 2. A template with what's coming (D1 databases, required secrets), a prefix, sign-in and the
//    acceptance interface configured: every database is created and its id rendered, every name
//    carries the prefix, and the right secrets are generated.
// 3. Rerun on the same account (the upgrade): nothing is created, no secret but SETUP_TOKEN is
//    replaced, the gateway deploys before the web UI.
// 4. --new-claim issues a new claim, and only that; --rotate replaces exactly what it names.
// 5. Image tags: the hash covers every input of each Dockerfile, and the workflow builds every
//    image the template names.
// 6. The preflight: an account without R2 and a hostname with a DNS record are refused together,
//    before anything is built or created; a zone off Cloudflare's nameservers is warned about; a
//    real deploy from uncommitted changes to tracked files is refused, and one off a release warned.
//
//   node tests/selfhost/run.ts [--no-build]
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dockerfileInputs,
  imageTag,
  root,
} from "../../scripts/selfhost/images.ts";
import { parseJsonc } from "../../scripts/selfhost/jsonc.ts";
import { StillFilling, migrate } from "../../scripts/selfhost/migrate.ts";
import type { MigrateOptions } from "../../scripts/selfhost/migrate.ts";
import {
  checkCheckout,
  checkHostname,
} from "../../scripts/selfhost/preflight.ts";
import type { Finding, Lookup } from "../../scripts/selfhost/preflight.ts";
import { resourcesOf } from "../../scripts/selfhost/render.ts";
import type { Template } from "../../scripts/selfhost/render.ts";
import { gitIn } from "../../scripts/selfhost/stops.ts";
import type { DryState } from "../../scripts/selfhost/wrangler.ts";

/** One entry of a dry run's command log. */
interface LogEntry {
  effect: string;
  args: string[];
}
/** What a dry run's log file records, with its stdout. */
interface DryRun {
  log: LogEntry[];
  created: string[];
  put: string[];
  stdout: string;
}
/** A generated wrangler config, as far as these checks read it. */
interface Generated {
  name: string;
  routes: { pattern: string; custom_domain: boolean }[];
  workers_dev: boolean;
  vars: Record<string, string>;
  d1_databases: {
    binding: string;
    database_name: string;
    database_id: string;
  }[];
  ratelimits: { namespace_id: string }[];
  queues: {
    producers: { queue: string; dead_letter_queue?: string | undefined }[];
    consumers: { queue: string; dead_letter_queue?: string | undefined }[];
  };
  r2_buckets: { bucket_name: string }[];
  services: { service: string; binding?: string }[];
  containers: {
    class_name: string;
    images: Record<string, { image?: string }>;
  }[];
}
/** The instance's state file, as far as these checks read it. */
interface State {
  d1: {
    name: string;
    uuid: string;
    accounts?: { login: string; type: string }[];
  }[];
  queues: string[];
  r2: Record<
    string,
    {
      lifecycle: { id: string; prefix: string; action: string }[];
      objects?: Record<string, string>;
    }
  >;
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
const t0 = Date.now();

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${name}`);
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

/** One dry run; returns its log (wrangler commands, what it created, which secrets it set). */
function selfhost(
  name: string,
  args: string[],
  env: Record<string, string> = {},
): DryRun {
  const logFile = join(dir, `${name}.log.json`);
  const out = join(dir, `${name}.out`);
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
        env: { ...process.env, GITHOST_SELFHOST_LOG: logFile, ...env },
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
  return {
    ...(JSON.parse(readFileSync(logFile, "utf8")) as Omit<DryRun, "stdout">),
    stdout: String(stdout),
  };
}
const deploys = (r: DryRun) =>
  r.log
    .filter((l) => l.effect === "deploy")
    .map((l) => l.args[l.args.indexOf("-c") + 1]);
const generated = <T = Generated>(rel: string) =>
  parseJsonc<T>(readFileSync(join(root, rel), "utf8"), rel);

const production = parseJsonc<Template>(
  readFileSync(join(root, "apps/gateway/wrangler.production.jsonc"), "utf8"),
);

// 1. main's template, fresh.
let r1!: DryRun;
await check(
  "main's template on a fresh account: creates everything, deploys gateway (no WEB), web, gateway",
  () => {
    r1 = selfhost("main", [
      "--host",
      "git.example.com",
      "--config",
      join(dir, "main.jsonc"),
      "--state",
      join(dir, "main-state.json"),
    ]);
    const res = resourcesOf(production);
    for (const q of res.queues)
      assert(r1.created.includes(`queue ${q}`), `queue ${q} not created`);
    for (const b of res.r2)
      assert(r1.created.includes(`R2 bucket ${b}`), `bucket ${b} not created`);
    assert(
      r1.created.includes("R2 lifecycle expire-fetch-tmp") &&
        r1.created.includes("R2 lifecycle expire-ci-live"),
      "lifecycle rules not added",
    );
    eqSet(
      r1.put,
      [
        "INTERNAL_SECRET",
        "AUTH_SECRET",
        "JOB_TOKEN_KEYS",
        "SETUP_TOKEN",
        "ADMIN_CLAIM",
        "VAPID_KEYS",
      ],
      "secrets set",
    );
    assert(
      !(
        "VAPID_SUBJECT" in
        generated("apps/gateway/wrangler.selfhost-dry-run.jsonc").vars
      ),
      "VAPID_SUBJECT rendered without push.subject",
    );
    assert(
      deploys(r1).join(" ") ===
        "wrangler.selfhost-dry-run-first.jsonc wrangler.selfhost-dry-run.json wrangler.selfhost-dry-run.jsonc",
      `deploy order: ${deploys(r1).join(",")}`,
    );
    // Each consumer's batch is production's (apps/gateway/test/batches.test.ts holds the template
    // to the code's BATCHES): a self-hosted instance is a production too.
    const sizes = (t: Template) =>
      Object.fromEntries(
        (t.queues?.consumers ?? []).map((c) => [
          c.queue.replace(/^[^-]+(?=-)/, "githost"),
          c.max_batch_size,
        ]),
      );
    const rendered = generated<Template>(
      "apps/gateway/wrangler.selfhost-dry-run.jsonc",
    );
    assert(
      JSON.stringify(sizes(rendered)) === JSON.stringify(sizes(production)),
      `rendered batch sizes ${JSON.stringify(sizes(rendered))}, production's ${JSON.stringify(sizes(production))}`,
    );
    const first = generated<Template>(
      "apps/gateway/wrangler.selfhost-dry-run-first.jsonc",
    );
    assert(
      !(first.services ?? []).some((s) => s.binding === "WebService"),
      "the first gateway deploy binds WEB",
    );
  },
);

// 2. What's coming, with every option.
const fixture = structuredClone(production);
fixture.d1_databases = [
  {
    binding: "accounts",
    database_name: "githost-accounts",
    database_id: "00000000-0000-0000-0000-000000000000",
  },
  {
    binding: "DB_INDEX",
    database_name: "githost-index",
    database_id: "00000000-0000-0000-0000-000000000000",
  },
];
const fixturePath = join(dir, "wrangler.template.jsonc");
writeFileSync(fixturePath, JSON.stringify(fixture, null, 2));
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
writeAuth(join(dir, "acme-state.json.secrets"), acmeSignin);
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
  "--template",
  fixturePath,
  "--state",
  join(dir, "acme-state.json"),
];
let r2!: DryRun;
await check(
  "D1, prefix, sign-in and acceptance: databases created and rendered, names prefixed, secrets generated",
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
      ],
      "secrets set",
    );
    const gw = generated("apps/gateway/wrangler.selfhost-dry-run.jsonc");
    const state = JSON.parse(
      readFileSync(join(dir, "acme-state.json"), "utf8"),
    ) as State;
    for (const d of gw.d1_databases) {
      const real = state.d1.find((x) => x.name === d.database_name);
      assert(
        real !== undefined && real.uuid === d.database_id,
        `${d.binding}: id ${d.database_id} isn't ${d.database_name}'s`,
      );
    }
    const route = gw.routes[0];
    assert(
      gw.name === "acme-gateway" &&
        route?.pattern === "code.acme.dev" &&
        route.custom_domain,
      `name/route: ${gw.name} ${JSON.stringify(gw.routes)}`,
    );
    assert(gw.workers_dev === false, "workers_dev isn't off");
    // The dev clock moves Date.now and every alarm (apps/gateway/src/devclock.ts): only a local
    // serve may turn it on, never a deployed config or command.
    assert(
      !("DEV_CLOCK" in gw.vars) &&
        !("DEV_CLOCK" in (production.vars ?? {})) &&
        !r1.log.some((l) => l.args.some((x) => x.includes("DEV_CLOCK"))),
      "a deployed gateway sets DEV_CLOCK",
    );
    assert(
      gw.vars.VAPID_SUBJECT === "mailto:ops@acme.dev",
      `VAPID_SUBJECT ${String(gw.vars.VAPID_SUBJECT)}`,
    );
    assert(
      gw.vars.PUBLIC_ORIGIN === "https://code.acme.dev",
      `PUBLIC_ORIGIN ${gw.vars.PUBLIC_ORIGIN}`,
    );
    assert(
      gw.vars.AUTH_OIDC_ISSUER === "https://idp.example.com" &&
        gw.vars.AUTH_OIDC_NAME === "Okta",
      "sign-in vars",
    );
    // A client id is a secret: never a var, never in a rendered file, never printed.
    assert(
      !Object.keys(gw.vars).some((k) =>
        /^AUTH_\w+_CLIENT_(ID|SECRET)$/.test(k),
      ),
      `a client credential is a var: ${Object.keys(gw.vars).join(", ")}`,
    );
    const rendered = readFileSync(
      join(root, "apps/gateway/wrangler.selfhost-dry-run.jsonc"),
      "utf8",
    );
    for (const v of Object.values(acmeSignin))
      assert(
        !rendered.includes(v) && !r2.stdout.includes(v),
        "a sign-in credential reached the rendered config or the output",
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
      gw.ratelimits.every((x) => x.namespace_id === "4242"),
      "rate limit namespace",
    );
    // eventShards 3, from before one queue each (scripts/selfhost/render.ts drainShards): shards 1
    // and 2 of each queue drain through consumers configured as shard 0's, nothing sends to them,
    // and the run says to remove eventShards once they're empty.
    const queues =
      generated<Template>("apps/gateway/wrangler.selfhost-dry-run.jsonc")
        .queues ?? {};
    assert(gw.vars.EVENT_SHARDS === undefined, "EVENT_SHARDS is set");
    assert(
      queues.producers?.every((p) => !/-\d+$/.test(p.queue)) === true,
      `a producer on a shard queue: ${JSON.stringify(queues.producers)}`,
    );
    for (const queue of ["acme-events", "acme-index", "acme-notify-deliver"]) {
      const c0 = queues.consumers?.find((c) => c.queue === queue);
      for (const i of [1, 2]) {
        const c = queues.consumers?.find((x) => x.queue === `${queue}-${i}`);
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
          (q.dead_letter_queue === undefined ||
            q.dead_letter_queue.startsWith("acme-")),
      ),
      "queue names",
    );
    assert(
      gw.r2_buckets.every((b) => b.bucket_name === "acme-packs"),
      "bucket name",
    );
    assert(
      gw.services.every((s) => s.service === "acme-web"),
      "WEB binding",
    );
    for (const c of gw.containers)
      for (const [k, img] of Object.entries(c.images))
        assert(
          /^registry\.cloudflare\.com\/[0-9a-f]{32}\/acme-[a-z]+@sha256:[0-9a-f]{64}$/.test(
            img.image ?? "",
          ),
          `${c.class_name}/${k}: ${JSON.stringify(img)}`,
        );
    const web = generated<{
      name: string;
      services: { service: string }[];
      workers_dev: boolean;
    }>("apps/web/dist/server/wrangler.selfhost-dry-run.json");
    assert(
      web.name === "acme-web" &&
        web.services.every((s) => s.service === "acme-gateway") &&
        web.workers_dev === false,
      `web: ${web.name} ${JSON.stringify(web.services)}`,
    );
  },
);

// 3. The upgrade: the same command again.
await check(
  "rerun (the upgrade): creates nothing, keeps every secret but SETUP_TOKEN, deploys gateway then web",
  () => {
    const r3 = selfhost("acme-again", acmeArgs);
    eqSet(r3.created, [], "created");
    eqSet(r3.put, ["SETUP_TOKEN", ...SIGNIN_PUT], "secrets set");
    assert(
      r3.log.every((l) => l.effect !== "create"),
      "a create command ran",
    );
    assert(
      deploys(r3).join(" ") ===
        "wrangler.selfhost-dry-run.jsonc wrangler.selfhost-dry-run.json",
      `deploy order: ${deploys(r3).join(",")}`,
    );
  },
);

await check(
  "lifecycle: each rule records what its flags say; a lost multipart-abort rule comes back as one",
  () => {
    const stateFile = join(dir, "acme-state.json");
    const actions = () => {
      const b = (JSON.parse(readFileSync(stateFile, "utf8")) as State).r2[
        "acme-packs"
      ];
      assert(b !== undefined, "no acme-packs bucket");
      return b.lifecycle.map((r) => `${r.id}: ${r.action}`);
    };
    eqSet(
      actions(),
      [
        "Default Multipart Abort Rule: Abort incomplete multipart uploads after 7 days",
        "expire-fetch-tmp: Expire objects after 1 days",
        "expire-ci-live: Expire objects after 7 days",
      ],
      "rules",
    );
    const st = JSON.parse(readFileSync(stateFile, "utf8")) as State;
    const b = st.r2["acme-packs"];
    assert(b !== undefined, "no acme-packs bucket");
    b.lifecycle = b.lifecycle.filter((r) => !/^Abort/.test(r.action));
    writeFileSync(stateFile, JSON.stringify(st));
    const r = selfhost("acme-lifecycle", acmeArgs);
    eqSet(r.created, ["R2 lifecycle abort-multipart"], "created");
    eqSet(
      actions(),
      [
        "expire-fetch-tmp: Expire objects after 1 days",
        "expire-ci-live: Expire objects after 7 days",
        "abort-multipart: Abort incomplete multipart uploads after 7 days",
      ],
      "rules",
    );
  },
);

await check("--new-claim: a new claim, nothing else new", () => {
  const r4 = selfhost("acme-claim", [...acmeArgs, "--new-claim"]);
  eqSet(r4.put, ["SETUP_TOKEN", "ADMIN_CLAIM", ...SIGNIN_PUT], "secrets set");
});

await check(
  "--rotate: replaces exactly the secrets named; refuses ones it can't make",
  () => {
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

await check(
  "private images: GITHOST_GHCR_TOKEN reaches the source registry's token endpoint, and nothing keeps it",
  () => {
    const token = "ghp_dryrunonly0123456789";
    const r = selfhost("acme-private", acmeArgs, {
      GITHOST_GHCR_TOKEN: token,
      GITHOST_GHCR_USER: "acme-bot",
    });
    eqSet(r.put, ["SETUP_TOKEN", ...SIGNIN_PUT], "secrets set");
    for (const f of [
      acmeCfg,
      join(dir, "acme-state.json"),
      join(root, "apps/gateway/wrangler.selfhost-dry-run.jsonc"),
    ])
      assert(
        !readFileSync(f, "utf8").includes(token),
        `the token was written to ${f}`,
      );
  },
);

// The secrets folder (scripts/selfhost/secrets.ts).
await check(
  "secrets folder: the gateway's keys kept in its env file, private; the README a table of every file; no value printed",
  () => {
    const folder = join(dir, "acme-state.json.secrets");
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

// 4. Versions and required stops (scripts/selfhost/stops.ts), against this checkout's own history:
// the stop is HEAD~1, so HEAD is past it.
const rev = (r: string) =>
  execFileSync("git", ["-C", root, "rev-parse", r], {
    encoding: "utf8",
  }).trim();
const head = rev("HEAD");
const record = (stateFile: string, bucket: string): Deployed | null => {
  const raw = (JSON.parse(readFileSync(stateFile, "utf8")) as State).r2[bucket]
    ?.objects?.["selfhost/deployed.json"];
  return raw !== undefined ? (JSON.parse(raw) as Deployed) : null;
};
const setRecord = (
  stateFile: string,
  bucket: string,
  value: Deployed | null,
) => {
  const st = JSON.parse(readFileSync(stateFile, "utf8")) as State;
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
    const a = record(join(dir, "acme-state.json"), "acme-packs");
    assert(a?.commit === head, `acme's record: ${JSON.stringify(a)}`);
    const put = r1.log.findIndex((l) => l.effect === "write");
    const lastDeploy = r1.log.findLastIndex((l) => l.effect === "deploy");
    assert(put > lastDeploy, "the record was written before the deploy");
  },
);

await check(
  "reserved logins: refuses to deploy over accounts that hold one, naming them; --accept-reserved deploys",
  () => {
    const st = join(dir, "acme-state.json");
    const seed = (accounts?: { login: string; type: string }[]) => {
      const state = JSON.parse(readFileSync(st, "utf8")) as State;
      const db = state.d1.find((d) => d.name === "acme-accounts");
      assert(db !== undefined, "acme has no accounts database");
      if (accounts !== undefined) db.accounts = accounts;
      else delete db.accounts;
      writeFileSync(st, JSON.stringify(state));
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
    seed();
  },
);

await check(
  "required stops: refuses to skip one, says how; passes a new instance, one at the stop, and --deployed",
  () => {
    const stops = { GITHOST_SELFHOST_STOPS: rev("HEAD~1") };
    const st = join(dir, "acme-state.json");
    const refused = (name: string, args = acmeArgs) => {
      try {
        selfhost(name, args, stops);
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    };
    // An instance that runs a version before the stop.
    setRecord(st, "acme-packs", {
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
      record(st, "acme-packs")!.commit === rev("HEAD~2"),
      "a refused run changed the record",
    );
    // An existing instance with no record (deployed before records): refused, unless told.
    setRecord(st, "acme-packs", null);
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
      record(st, "acme-packs")!.commit === head,
      "--deployed: not recorded",
    );
    assert(/over /.test(told.stdout), "--deployed: no version line");
    // At the stop: passes.
    setRecord(st, "acme-packs", {
      version: rev("HEAD~1"),
      commit: rev("HEAD~1"),
    });
    selfhost("stop-at", acmeArgs, stops);
    // A new instance passes whatever it deploys.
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

await check(
  "required stops, down: refuses to go back across a contract, says restore instead; allows a rollback on one side of it",
  () => {
    // An instance running something newer than this checkout: a child of HEAD (an object, no ref).
    const child = execFileSync(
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
        "newer",
      ],
      { encoding: "utf8" },
    ).trim();
    const st = join(dir, "acme-state.json");
    const refusedWith = (name: string, stops: string) => {
      try {
        selfhost(name, acmeArgs, { GITHOST_SELFHOST_STOPS: stops });
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    };
    // The contract is the child: HEAD is before it.
    setRecord(st, "acme-packs", { version: "v9.9.9", commit: child });
    const down = refusedWith("down-contract", `${rev("HEAD~1")}:${child}`);
    assert(
      down !== null &&
        /restore from a point in time/.test(down) &&
        /can't roll back/.test(down),
      `going back across the contract wasn't refused: ${down}`,
    );
    assert(
      record(st, "acme-packs")!.commit === child,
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
    setRecord(st, "acme-packs", {
      version: "f".repeat(40),
      commit: "f".repeat(40),
    });
    const unknown = refusedWith("down-unknown", rev("HEAD~1"));
    assert(
      unknown !== null && /git fetch --tags/.test(unknown),
      `an unknown running commit wasn't refused: ${unknown}`,
    );
    setRecord(st, "acme-packs", { version: head, commit: head });
  },
);

await check(
  "rollback floor: the record carries the latest contract; an older checkout that doesn't list it still refuses to go below it",
  () => {
    const child = execFileSync(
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
        "newer contract",
      ],
      { encoding: "utf8" },
    ).trim();
    const st = join(dir, "acme-state.json");
    const run = (name: string, stops: string) => {
      try {
        selfhost(name, acmeArgs, { GITHOST_SELFHOST_STOPS: stops });
      } catch (e) {
        return (e as Error).message;
      }
      return null;
    };
    // Recorded: a run past a contract records it as the floor.
    setRecord(st, "acme-packs", { version: head, commit: head });
    assert(
      run("floor-record", `${rev("HEAD~2")}:${rev("HEAD~1")}`) === null,
      "a run at the far side of a contract was refused",
    );
    assert(
      record(st, "acme-packs")!.floor?.commit === rev("HEAD~1"),
      `floor not recorded: ${JSON.stringify(record(st, "acme-packs")!.floor)}`,
    );
    // Kept: a checkout that lists no contract keeps the floor a newer release wrote.
    assert(
      run("floor-keep", rev("HEAD~2")) === null,
      "a run above the floor was refused",
    );
    assert(
      record(st, "acme-packs")!.floor?.commit === rev("HEAD~1"),
      "a checkout that lists fewer contracts dropped the floor",
    );
    // Refused: the instance runs a newer release whose contract (the child) this checkout doesn't list.
    setRecord(st, "acme-packs", {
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
      record(st, "acme-packs")!.commit === child,
      "a refused run changed the record",
    );
    // A floor this checkout can't resolve: fetch first.
    setRecord(st, "acme-packs", {
      version: head,
      commit: head,
      floor: { version: "v9.9.9", commit: "e".repeat(40) },
    });
    const unknown = run("floor-unknown", rev("HEAD~2"));
    assert(
      unknown !== null && /git fetch --tags/.test(unknown),
      `an unknown floor wasn't refused: ${unknown}`,
    );
    setRecord(st, "acme-packs", { version: head, commit: head });
  },
);

await check(
  "unused resources: listed after a release drops them, carried until pruned; --prune needs --yes, deletes exactly those",
  () => {
    const withLegacy = structuredClone(production);
    withLegacy.d1_databases = [
      ...(withLegacy.d1_databases ?? []),
      {
        binding: "DB_LEGACY",
        database_name: "githost-legacy",
        database_id: "00000000-0000-0000-0000-000000000000",
      },
    ];
    const legacyQ = { binding: "LEGACY_Q", queue: "githost-legacy-q" }; // a binding too: wrangler's shape, wider than render.ts reads
    withLegacy.queues!.producers = [...withLegacy.queues!.producers!, legacyQ];
    const a = join(dir, "with-legacy.jsonc");
    writeFileSync(a, JSON.stringify(withLegacy));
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
    const stateNow = () => JSON.parse(readFileSync(st, "utf8")) as State;
    selfhost("shrink-1", [...base, "--template", a]);
    assert(
      stateNow().d1.some((d) => d.name === "shrink-legacy") &&
        stateNow().queues.includes("shrink-legacy-q"),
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
        stateNow().d1.some((d) => d.name === "shrink-legacy"),
      `--prune without --yes: ${refused}`,
    );
    const r5 = selfhost("shrink-prune", [...base, "--prune", "--yes"]);
    const deleted = r5.log
      .filter((l) => l.effect === "delete")
      .map((l) => l.args.slice(0, 3).join(" "));
    eqSet(
      deleted,
      ["d1 delete shrink-legacy", "queues delete shrink-legacy-q"],
      "deleted",
    );
    assert(
      !stateNow().d1.some((d) => d.name === "shrink-legacy") &&
        stateNow().queues.includes("shrink-events"),
      "pruned the wrong things",
    );
    assert(
      !/No longer used/.test(selfhost("shrink-after", base).stdout),
      "still listed after pruning",
    );
    // A record from before records listed resources: the template at its commit stands in.
    const last = production.queues!.producers!.at(-1)!.queue;
    const less = structuredClone(production);
    const lq = less.queues!;
    lq.producers = lq.producers!.filter((q) => q.queue !== last);
    lq.consumers = (lq.consumers ?? []).filter(
      (q) => q.queue !== last && q.dead_letter_queue !== last,
    );
    const lessPath = join(dir, "less.jsonc");
    writeFileSync(lessPath, JSON.stringify(less));
    setRecord(st, "shrink-packs", { version: head, commit: head });
    const r7 = selfhost("shrink-old-record", [...base, "--template", lessPath]);
    assert(
      new RegExp(
        `No longer used by this release: shrink-${last.replace(/^githost-/, "")} \\(queue\\)`,
      ).test(r7.stdout),
      `old record: ${r7.stdout.split("\n").slice(-6).join("\n")}`,
    );
  },
);

// 4b. The preflight (scripts/selfhost/preflight.ts): what would stop a run partway is said before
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
    const after = JSON.parse(readFileSync(st, "utf8")) as DryState;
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
    const after = JSON.parse(readFileSync(st, "utf8")) as DryState;
    assert(
      (after.dns?.records?.["staging.githost.ai"] ?? []).length > 0,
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

// 5. The post-deploy sync outlasting its token (scripts/selfhost/migrate.ts).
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

// 5. Images.
await check(
  "image tags: every Dockerfile input is hashed; a change to one changes the tag",
  () => {
    for (const img of resourcesOf(production).images) {
      const df = join("apps/gateway", img.dockerfile!).replace(
        /^apps\/gateway\/\.\.\/\.\.\//,
        "",
      );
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
  "the images workflow builds every image the template names, tagged by scripts/selfhost/images.ts",
  () => {
    const wf = readFileSync(join(root, ".github/workflows/images.yml"), "utf8");
    for (const img of resourcesOf(production).images) {
      const df = img.dockerfile!.replace(/^\.\.\/\.\.\//, "");
      assert(
        wf.includes(`dockerfile: ${df}`) &&
          wf.includes(`name: githost-${img.key}`),
        `images.yml doesn't build ${img.key} (${df})`,
      );
    }
    assert(
      wf.includes("node scripts/selfhost/images.ts tag"),
      "images.yml doesn't tag with images.ts",
    );
    assert(
      /platforms:\s*linux\/amd64/.test(wf),
      "images.yml doesn't build linux/amd64",
    );
  },
);

for (const f of [
  "wrangler.selfhost-dry-run.jsonc",
  "wrangler.selfhost-dry-run-first.jsonc",
])
  rmSync(join(root, "apps/gateway", f), { force: true });
if (failures === 0) rmSync(dir, { recursive: true, force: true });
console.log(
  `\nselfhost: ${failures > 0 ? `${failures} failed (logs in ${dir})` : "all passed"} in ${((Date.now() - t0) / 1000).toFixed(0)} s`,
);
process.exit(failures > 0 ? 1 : 0);
