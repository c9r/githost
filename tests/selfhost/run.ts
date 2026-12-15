#!/usr/bin/env node
// The gate's proof of `pnpm selfhost`, short of a Cloudflare account: dry runs of the real `cf`
// against a stand-in of Cloudflare's API (scripts/selfhost/dry-api.ts) and the stand-in registries.
// The first run builds every Worker for its instance and checks each with `cf deploy --dry-run`;
// the rest are quick (GITHOST_SELFHOST_DEPLOY_CHECK=skip): the same run, its deploys recorded
// without building, in the order config/workers.ts's edges give.
//
// Nothing here names a Worker's resources or secrets: what each Worker declares is read from its
// resources.ts (scripts/selfhost/render.ts productionResources), as selfhost reads it.
//
// 1. The full run: every Worker built for the instance, the order read from what each build binds,
//    leaves first, every deploy checked, each Worker given exactly the secrets it declares.
// 2. A fresh instance, quick: every resource every Worker declares is created and resolved; each
//    Worker's secrets, one SERVICE_KEYS each and the shared ones the same everywhere; the public
//    keys derived as vars where declared; the public Workers' hostnames; the order's refusals.
// 3. What's coming (a D1 database with migrations, a var an operator sets), a prefix, sign-in and
//    the acceptance interface: names prefixed, migrations applied, sign-in reaching auth, vars set
//    only where declared.
// 4. Reruns (the upgrade): nothing created or given; a lost or newly declared secret is given back
//    from the folder; --new-claim and --rotate replace exactly what they name, keeping old kids.
// 5. The secrets folder: one file per Worker, mode 600, outside the checkout.
// 6. Versions, required stops, reserved logins, unused resources.
// 7. The preflight: an account without R2 and a hostname with a DNS record are refused together,
//    before anything is built or created; a zone off Cloudflare's nameservers is warned about; a
//    real deploy from uncommitted changes to tracked files is refused, and one off a release warned.
// 8. Image tags.
//
//   node tests/selfhost/run.ts [--no-build]
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WorkerResources } from "../../config/resources.ts";
import {
  WORKERS,
  edgesIn,
  workerSpec,
  type Role,
} from "../../config/workers.ts";
import type { DryState, LogEntry } from "../../scripts/selfhost/dry-api.ts";
import {
  dockerfileInputs,
  imageTag,
  root,
} from "../../scripts/selfhost/images.ts";
import type { Instance } from "../../scripts/selfhost/instance.ts";
import { parseJsonc } from "../../scripts/selfhost/jsonc.ts";
import { publicKeys } from "../../scripts/selfhost/keys.ts";
import { BUILT, deployOrder } from "../../scripts/selfhost/order.ts";
import {
  checkCheckout,
  checkHostname,
} from "../../scripts/selfhost/preflight.ts";
import type { Finding, Lookup } from "../../scripts/selfhost/preflight.ts";
import {
  productionResources,
  provisionOf,
} from "../../scripts/selfhost/render.ts";
import { inside } from "../../scripts/selfhost/secrets.ts";
import { gitIn } from "../../scripts/selfhost/stops.ts";

/** What a dry run's log file records, with its stdout. */
interface DryRun {
  log: LogEntry[];
  created: string[];
  /** The deployed names, in the order they deployed. */
  order: string[];
  /** The secrets this run gave each Worker, by deployed name. */
  put: Record<string, string[]>;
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
  rateLimitNamespaces?: Record<string, string>;
  signin: { oidc: { name: string } };
}

const dir = mkdtempSync(join(tmpdir(), "githost-selfhost-test-"));
let failures = 0;
let built = process.argv.includes("--no-build");
/** Runs that build every Worker and check them with `cf deploy --dry-run`; the rest are quick. */
let fullRuns = 1;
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
  if (full) fullRuns--;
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
  return {
    ...readJson<Omit<DryRun, "stdout">>(logFile),
    stdout: String(stdout),
  };
}
/** Each deploy's Worker, in order. */
const deploys = (r: DryRun) =>
  r.log.filter((l) => l.effect === "deploy").map((l) => l.worker ?? "?");
/** The instance file the last dry run wrote (scripts/selfhost/instance.ts). */
const instance = () =>
  readJson<Instance>(join(root, ".cloudflare/selfhost-dry-run/instance.json"));
const workerOf = (i: Instance, role: Role) => {
  const w = i.workers?.[role];
  assert(w !== undefined, `the instance has no ${role} Worker`);
  return w;
};
const stateOf = (file: string) => readJson<DryState>(file);
/** The pretend account's D1 database, as the stand-in keeps it: a SQLite file. */
const d1File = (stateFile: string, name: string) => {
  const db = stateOf(stateFile).d1.find((d) => d.name === name);
  assert(db !== undefined, `${stateFile}: no D1 database ${name}`);
  return join(`${stateFile}.d1`, `${db.uuid}.sqlite`);
};
const secretsFolder = (stateFile: string) => `${stateFile}.secrets`;
/** A Worker's values in the secrets folder. */
const keptFor = (stateFile: string, role: Role): Record<string, string> => {
  const f = join(secretsFolder(stateFile), `${role}.json`);
  return existsSync(f) ? readJson<Record<string, string>>(f) : {};
};

const production = productionResources();
const roles = WORKERS.map((w) => w.role);
/** The Workers that declare `secret`. */
const holders = (secret: string) =>
  roles.filter((r) => production[r].secrets.includes(secret));
const resourcesFile = (
  name: string,
  r: Partial<Record<Role, WorkerResources>>,
) => {
  const f = join(dir, `${name}.resources.json`);
  writeFileSync(f, JSON.stringify(r, null, 2));
  return f;
};
/** What a Worker declares that a run without sign-in, Stripe or acceptance gives it. */
const OPERATORS = /^(AUTH_\w+_CLIENT_SECRET|STRIPE_\w+|ACCEPTANCE_TOKEN)$/;
const plainSecrets = (role: Role) =>
  production[role].secrets.filter((s) => !OPERATORS.test(s));

// 1. The full run: every Worker built and checked.
const fullState = join(dir, "full-state.json");
await check(
  "full: every Worker built for the instance and checked by cf deploy --dry-run, in the order its bindings need",
  () => {
    let r: DryRun;
    try {
      r = selfhost("full", [
        "--host",
        "git.example.com",
        "--config",
        join(dir, "full.jsonc"),
        "--state",
        fullState,
      ]);
    } catch (e) {
      const m = (e as Error).message;
      const binds =
        /✗ (\S+) binds (\S+), which this instance doesn't deploy/.exec(m);
      if (binds !== null)
        throw new Error(
          `${binds[1]}'s build binds ${binds[2]}, which isn't one of config/workers.ts's Workers: its cloudflare.config.ts isn't on config/worker-config.ts yet (for web, plat-web's transport switch). Every other check runs quick meanwhile.\n${m}`,
        );
      throw e;
    }
    const names = new Map(roles.map((role) => [`githost-${role}`, role]));
    eqSet(deploys(r), names.keys(), "deployed");
    // Each Worker after every Worker its build binds: read from the Build Output, as selfhost reads it.
    for (const role of roles) {
      const out = readJson<{ env?: Record<string, { worker?: unknown }> }>(
        join(root, workerSpec(role).dir, BUILT),
      );
      for (const b of Object.values(out.env ?? {}))
        if (typeof b.worker === "string" && b.worker !== `githost-${role}`)
          assert(
            r.order.indexOf(b.worker) < r.order.indexOf(`githost-${role}`),
            `githost-${role} deployed before ${b.worker}, which it binds: ${r.order.join(" → ")}`,
          );
    }
    const st = stateOf(fullState);
    for (const role of roles)
      eqSet(
        st.workers[`githost-${role}`]?.secrets ?? [],
        plainSecrets(role),
        `githost-${role}'s secrets after its checked deploy`,
      );
  },
);

// 2. A fresh instance, quick.
const mainState = join(dir, "main-state.json");
const mainArgs = [
  "--host",
  "git.example.com",
  "--config",
  join(dir, "main.jsonc"),
  "--state",
  mainState,
];
let r1!: DryRun;
await check(
  "fresh: every resource every Worker declares is created once, its id in the instance; every Worker deploys once",
  () => {
    r1 = selfhost("main", mainArgs);
    const p = provisionOf(production);
    const st = stateOf(mainState);
    eqSet(
      st.d1.map((d) => d.name),
      p.d1.map((d) => d.name),
      "D1",
    );
    eqSet(Object.keys(st.r2), p.r2, "R2");
    eqSet(st.kv ?? [], p.kv, "KV");
    eqSet(st.queues, p.queues, "queues");
    eqSet(
      deploys(r1),
      roles.map((r) => `githost-${r}`),
      "deployed",
    );
    const i = instance();
    for (const role of roles) {
      const w = workerOf(i, role);
      assert(w.name === `githost-${role}`, `${role} is named ${w.name}`);
      for (const d of w.resources.d1)
        assert(
          d.id === st.d1.find((x) => x.name === d.name)?.uuid,
          `${role}'s ${d.binding}: id ${String(d.id)}`,
        );
      for (const k of w.resources.kv)
        assert(
          (k.id ?? "") !== "",
          `${role}'s KV ${k.binding} has no id in the instance`,
        );
      for (const c of w.resources.containers)
        assert(
          /^registry\.cloudflare\.com\/[0-9a-f]{32}\/githost-\w+@sha256:[0-9a-f]{64}$/.test(
            c.image ?? "",
          ),
          `${role}'s ${c.className} isn't pinned by digest: ${String(c.image)}`,
        );
    }
  },
);

await check(
  "secrets: each Worker given exactly what it declares; SERVICE_KEYS its own, a shared secret the same everywhere",
  () => {
    const st = stateOf(mainState);
    for (const role of roles) {
      eqSet(
        st.workers[`githost-${role}`]?.secrets ?? [],
        plainSecrets(role),
        `githost-${role}'s secrets`,
      );
      eqSet(
        r1.put[`githost-${role}`] ?? [],
        plainSecrets(role),
        `what the first run gave githost-${role}`,
      );
      eqSet(
        workerOf(instance(), role).resources.secrets,
        plainSecrets(role),
        `what githost-${role} declares`,
      );
    }
    const service = holders("SERVICE_KEYS").map(
      (r) => keptFor(mainState, r).SERVICE_KEYS,
    );
    assert(
      new Set(service).size === service.length && !service.includes(undefined),
      "two Workers share a SERVICE_KEYS, or one has none",
    );
    for (const s of ["IMAGE_PROXY_KEYS", "PRINCIPAL_KEYS", "DATA_KEYS"]) {
      const v = holders(s).map((r) => keptFor(mainState, r)[s]);
      assert(
        v.length > 0 && v.every((x) => x !== undefined && x === v[0]),
        `${s} isn't one value across ${holders(s).join(", ")}`,
      );
    }
    const ring = (role: Role, s: string) =>
      (
        JSON.parse(keptFor(mainState, role)[s] ?? "[]") as { kid: string }[]
      ).map((e) => e.kid);
    for (const [s, kid] of [
      ["PRINCIPAL_KEYS", "k1"],
      ["AUTH_SEAL_KEYS", "k1"],
      ["IMAGE_PROXY_KEYS", "k1"],
      ["DATA_KEYS", "c1"],
    ] as const)
      for (const role of holders(s))
        eqSet(ring(role, s), [kid], `${role}'s ${s} kids`);
  },
);

await check(
  "public keys: PRINCIPAL_PUBLIC_KEYS, SERVICE_PUBLIC_KEYS and VAPID_PUBLIC_KEY derived from the folder, set where declared",
  () => {
    const i = instance();
    const [principal] = holders("PRINCIPAL_KEYS");
    assert(principal !== undefined, "no Worker holds PRINCIPAL_KEYS");
    const want: Record<string, string> = {
      PRINCIPAL_PUBLIC_KEYS: JSON.stringify(
        publicKeys(keptFor(mainState, principal).PRINCIPAL_KEYS ?? "[]"),
      ),
      SERVICE_PUBLIC_KEYS: JSON.stringify(
        Object.fromEntries(
          holders("SERVICE_KEYS").map((r) => [
            r,
            publicKeys(keptFor(mainState, r).SERVICE_KEYS ?? "[]"),
          ]),
        ),
      ),
    };
    const [vapid] = holders("VAPID_KEYS");
    if (vapid !== undefined)
      want.VAPID_PUBLIC_KEY = (
        JSON.parse(keptFor(mainState, vapid).VAPID_KEYS ?? "{}") as {
          publicKey: string;
        }
      ).publicKey;
    for (const role of roles)
      for (const [k, v] of Object.entries(want)) {
        const got = workerOf(i, role).vars?.[k];
        if (k in production[role].vars)
          assert(got === v, `${role}'s ${k}: ${String(got)}`);
        else assert(got === undefined, `${role} doesn't read ${k}, but has it`);
      }
    // No private half anywhere in the instance file.
    assert(
      !/"d":/.test(
        readFileSync(
          join(root, ".cloudflare/selfhost-dry-run/instance.json"),
          "utf8",
        ),
      ),
      "a private key reached the instance file",
    );
  },
);

await check(
  "order: leaves first, from the edges; a cycle and a binding to no Worker are refused, named",
  () => {
    const edges = new Map(
      WORKERS.map((w) => [
        `githost-${w.role}`,
        edgesIn(w, "production").map((e) => `githost-${e.to}`),
      ]),
    );
    for (const [from, tos] of edges)
      for (const to of tos)
        assert(
          r1.order.indexOf(to) < r1.order.indexOf(from),
          `${from} deployed before ${to}: ${r1.order.join(" → ")}`,
        );
    let e = "";
    try {
      deployOrder(
        new Map([
          ["a", ["b"]],
          ["b", ["c"]],
          ["c", ["a"]],
        ]),
      );
    } catch (x) {
      e = (x as Error).message;
    }
    assert(/cycle \(a → b → c → a\)/.test(e), `cycle: ${e}`);
    e = "";
    try {
      deployOrder(new Map([["a", ["gone"]]]));
    } catch (x) {
      e = (x as Error).message;
    }
    assert(/a binds gone, which this instance doesn't deploy/.test(e), e);
    assert(
      deployOrder(
        new Map([
          ["x", []],
          ["y", ["x"]],
          ["z", []],
        ]),
      ).join() === "x,y,z",
      "unordered Workers didn't keep their order",
    );
  },
);

await check(
  "hostnames: each public Worker on its label under the instance's, and only those",
  () => {
    const i = instance();
    const dns = stateOf(mainState).dns?.records ?? {};
    for (const w of WORKERS) {
      const host = workerOf(i, w.role).host;
      if (w.host === undefined)
        assert(host === undefined, `${w.role} has a hostname: ${String(host)}`);
      else {
        const want =
          w.host === "" ? "git.example.com" : `${w.host}.git.example.com`;
        assert(host === want, `${w.role}'s hostname: ${String(host)}`);
        assert(want in dns, `no custom domain record for ${want}`);
      }
    }
  },
);

// 3. What's coming, with every option.
const migrations = join(dir, "migrations-index");
mkdirSync(migrations);
writeFileSync(
  join(migrations, "0001_init.sql"),
  "CREATE TABLE things (id INTEGER PRIMARY KEY, name TEXT);\n",
);
const [d1Owner] = roles.filter((r) => production[r].d1.length > 0);
assert(d1Owner !== undefined, "no Worker declares a D1 database");
const [varReader] = roles.filter((r) => production[r].secrets.length > 0);
assert(varReader !== undefined, "no Worker declares a secret");
const acmeResources = resourcesFile("acme", {
  [d1Owner]: {
    ...production[d1Owner],
    d1: [
      ...production[d1Owner].d1,
      { binding: "DB_INDEX", name: "githost-index", migrationsDir: migrations },
    ],
  },
  [varReader]: {
    ...production[varReader],
    vars: { ...production[varReader].vars, PLANS: "" },
  },
});
const acmeCfg = join(dir, "acme.jsonc");
writeFileSync(
  acmeCfg,
  JSON.stringify({
    signin: {
      github: { clientId: "Iv1.abc" },
      oidc: {
        issuer: "https://idp.example.com",
        clientId: "githost",
        name: "Okta",
      },
    },
    rateLimitNamespaces: { AnonLimiter: "4242" },
    push: { subject: "mailto:ops@acme.dev" },
    vars: { PLANS: '{"free":{}}', NOBODY_READS: "1" },
  }),
);
const acmeState = join(dir, "acme-state.json");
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
  "prefix: every resource and Worker named for the instance; a new D1 database created and its migrations applied",
  () => {
    r2 = selfhost("acme", acmeArgs);
    const st = stateOf(acmeState);
    for (const n of [
      ...st.d1.map((d) => d.name),
      ...Object.keys(st.r2),
      ...(st.kv ?? []),
      ...st.queues,
      ...Object.keys(st.workers),
    ])
      assert(n.startsWith("acme-"), `${n} doesn't carry the prefix`);
    const db = new DatabaseSync(d1File(acmeState, "acme-index"));
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((t) => String(t.name));
    db.close();
    assert(
      tables.includes("things") && tables.includes("d1_migrations"),
      `migrations not applied: ${tables.join(", ")}`,
    );
    assert(
      /acme-index: .*0001_init/.test(r2.stdout) ||
        /acme-index: /.test(r2.stdout),
      "the run didn't say what it applied",
    );
  },
);

await check(
  "sign-in: each configured provider's client id reaches the auth Worker, its client secret given to it",
  () => {
    const i = instance();
    const [secretHolder] = holders("AUTH_GITHUB_CLIENT_SECRET");
    assert(
      secretHolder !== undefined,
      "no Worker declares AUTH_GITHUB_CLIENT_SECRET",
    );
    const vars = workerOf(i, secretHolder).vars ?? {};
    const want = {
      AUTH_GITHUB_CLIENT_ID: "Iv1.abc",
      AUTH_OIDC_ISSUER: "https://idp.example.com",
      AUTH_OIDC_CLIENT_ID: "githost",
      AUTH_OIDC_NAME: "Okta",
    };
    for (const [k, v] of Object.entries(want))
      assert(
        vars[k] === v,
        `${secretHolder}'s ${k} is ${String(vars[k])}: its resources.ts doesn't declare it, so a configured provider can't sign anyone in (the run warned: ${/⚠ AUTH_\w+: no Worker/.test(r2.stdout) ? "yes" : "no"})`,
      );
    const put = r2.put[`acme-${secretHolder}`] ?? [];
    for (const s of ["AUTH_GITHUB_CLIENT_SECRET", "AUTH_OIDC_CLIENT_SECRET"])
      assert(put.includes(s), `${s} wasn't given to ${secretHolder}`);
    assert(
      !put.includes("AUTH_GOOGLE_CLIENT_SECRET"),
      "an unconfigured provider's secret was given",
    );
  },
);

await check(
  "acceptance, claim, rate limits and vars: each where declared, an undeclared var warned and set nowhere",
  () => {
    const i = instance();
    for (const role of roles) {
      const put = r2.put[`acme-${role}`] ?? [];
      assert(
        put.includes("ACCEPTANCE_TOKEN") ===
          production[role].secrets.includes("ACCEPTANCE_TOKEN"),
        `ACCEPTANCE_TOKEN on ${role}: ${String(put.includes("ACCEPTANCE_TOKEN"))}`,
      );
      for (const l of workerOf(i, role).resources.ratelimits)
        assert(
          l.binding !== "AnonLimiter" || l.namespaceId === "4242",
          `${role}'s AnonLimiter namespace: ${l.namespaceId}`,
        );
      const vars = workerOf(i, role).vars ?? {};
      assert(
        (vars.PLANS !== undefined) === (role === varReader),
        `PLANS on ${role}: ${String(vars.PLANS)}`,
      );
      assert(vars.NOBODY_READS === undefined, `NOBODY_READS on ${role}`);
    }
    assert(
      /⚠ NOBODY_READS: no Worker in this release reads it/.test(r2.stdout),
      "an undeclared var wasn't warned about",
    );
    const api = holders("ACCEPTANCE_TOKEN")[0];
    const apiHost = api !== undefined ? workerOf(i, api).host : undefined;
    assert(
      /signin\/claim\?code=/.test(r2.stdout) &&
        new RegExp(
          `https://${apiHost ?? "code.acme.dev"}/acceptance/\\* answers to it`,
        ).test(r2.stdout),
      "the claim link or the acceptance token's origin wasn't printed",
    );
    let refused = "";
    const badCfg = join(dir, "bad-vars.jsonc");
    writeFileSync(badCfg, JSON.stringify({ vars: { DATA_KEYS: "x" } }));
    try {
      selfhost("bad-vars", [
        "--host",
        "bad.example.com",
        "--config",
        badCfg,
        "--state",
        join(dir, "bad-state.json"),
      ]);
    } catch (e) {
      refused = (e as Error).message;
    }
    assert(
      /vars\.DATA_KEYS is a secret/.test(refused),
      `vars refusal: ${refused}`,
    );
  },
);

// 4. Reruns: the upgrade.
await check(
  "rerun: nothing created, no secret given, every Worker deployed again",
  () => {
    const r = selfhost("acme-rerun", acmeArgs);
    eqSet(r.created, [], "created");
    eqSet(Object.keys(r.put), [], "given");
    eqSet(
      deploys(r),
      roles.map((x) => `acme-${x}`),
      "deployed",
    );
    assert(
      /nothing new to create/.test(r.stdout) &&
        !/signin\/claim\?code=/.test(r.stdout),
      "the rerun said something new, or a new claim",
    );
  },
);

await check(
  "a secret a Worker lost, or newly declares, is given back from the folder, the same value",
  () => {
    const [lostOn] = holders("SERVICE_KEYS");
    assert(lostOn !== undefined, "no Worker holds SERVICE_KEYS");
    const st = stateOf(acmeState);
    const w = st.workers[`acme-${lostOn}`];
    assert(w !== undefined, `no acme-${lostOn}`);
    w.secrets = w.secrets.filter((s) => s !== "SERVICE_KEYS");
    writeFileSync(acmeState, JSON.stringify(st));
    const before = keptFor(acmeState, lostOn).SERVICE_KEYS;
    const r = selfhost("acme-lost", acmeArgs);
    eqSet(Object.keys(r.put), [`acme-${lostOn}`], "given to");
    eqSet(r.put[`acme-${lostOn}`] ?? [], ["SERVICE_KEYS"], "given");
    assert(
      keptFor(acmeState, lostOn).SERVICE_KEYS === before,
      "the lost SERVICE_KEYS came back as a new value",
    );
    // A Worker that newly declares a shared secret gets the instance's value.
    const [shared] = holders("IMAGE_PROXY_KEYS");
    const newcomer = roles.find(
      (x) => !production[x].secrets.includes("IMAGE_PROXY_KEYS"),
    );
    assert(shared !== undefined && newcomer !== undefined, "no shared secret");
    const more = resourcesFile("acme-more", {
      ...readJson<Partial<Record<Role, WorkerResources>>>(acmeResources),
      [newcomer]: {
        ...production[newcomer],
        secrets: [...production[newcomer].secrets, "IMAGE_PROXY_KEYS"],
      },
    });
    const args = acmeArgs.map((a) => (a === acmeResources ? more : a));
    const r2b = selfhost("acme-newly", args);
    eqSet(
      r2b.put[`acme-${newcomer}`] ?? [],
      ["IMAGE_PROXY_KEYS"],
      "newly declared",
    );
    assert(
      keptFor(acmeState, newcomer).IMAGE_PROXY_KEYS ===
        keptFor(acmeState, shared).IMAGE_PROXY_KEYS,
      "the newcomer's IMAGE_PROXY_KEYS isn't the instance's",
    );
  },
);

await check("--new-claim: a new claim, nothing else new", () => {
  const r = selfhost("acme-claim", [...acmeArgs, "--new-claim"]);
  const [claimer] = holders("ADMIN_CLAIM");
  eqSet(Object.keys(r.put), [`acme-${String(claimer)}`], "given to");
  eqSet(r.put[`acme-${String(claimer)}`] ?? [], ["ADMIN_CLAIM"], "given");
  assert(/signin\/claim\?code=/.test(r.stdout), "no claim link");
});

await check(
  "--rotate: the next kid first, every old one kept; twice keeps both; a key that needs two deploys is refused, saying why",
  () => {
    const [holder] = holders("DATA_KEYS");
    assert(holder !== undefined, "no Worker holds DATA_KEYS");
    const kids = () =>
      (
        JSON.parse(keptFor(acmeState, holder).DATA_KEYS ?? "[]") as {
          kid: string;
        }[]
      ).map((e) => e.kid);
    const first = selfhost("acme-rotate-1", [
      ...acmeArgs,
      "--rotate",
      "DATA_KEYS",
    ]);
    eqSet(
      Object.keys(first.put),
      holders("DATA_KEYS").map((x) => `acme-${x}`),
      "given to",
    );
    assert(kids().join() === "c2,c1", `after one rotation: ${kids().join()}`);
    selfhost("acme-rotate-2", [...acmeArgs, "--rotate", "DATA_KEYS"]);
    assert(kids().join() === "c3,c2,c1", `after two: ${kids().join()}`);
    let refused = "";
    try {
      selfhost("acme-rotate-service", [
        ...acmeArgs,
        "--rotate",
        "SERVICE_KEYS",
      ]);
    } catch (e) {
      refused = (e as Error).message;
    }
    assert(
      /--rotate SERVICE_KEYS: its rotation takes two deploys/.test(refused),
      refused,
    );
  },
);

// 5. The secrets folder (scripts/selfhost/secrets.ts).
await check(
  "secrets folder: one file per Worker holding what it has, private, outside the checkout",
  () => {
    const f = secretsFolder(mainState);
    assert((statSync(f).mode & 0o777) === 0o700, "the folder isn't 700");
    for (const role of roles) {
      const p = join(f, `${role}.json`);
      if (plainSecrets(role).length === 0) {
        assert(!existsSync(p), `${role} holds nothing but has a file`);
        continue;
      }
      assert((statSync(p).mode & 0o777) === 0o600, `${p} isn't 600`);
      eqSet(
        Object.keys(keptFor(mainState, role)),
        plainSecrets(role),
        `${role}.json`,
      );
    }
    assert(existsSync(join(f, "README.md")), "no README");
    assert(inside(join(root, "x"), root) && !inside(dir, root), "inside()");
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
      const db = new DatabaseSync(d1File(acmeState, "acme-directory"));
      db.exec(
        "CREATE TABLE IF NOT EXISTS accounts (login TEXT, login_lc TEXT, type TEXT); DELETE FROM accounts",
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
    // A new instance passes whatever it deploys. (Its hooks are off: the instance file says so.)
    writeFileSync(join(dir, "fresh.jsonc"), JSON.stringify({ hooks: false }));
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
    assert(
      instance().hooks === false,
      '"hooks": false didn\'t reach the instance',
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
    const [owner] = roles.filter((r) => production[r].d1.length > 0);
    const [producer] = roles.filter(
      (r) => production[r].queues.producers.length > 0,
    );
    assert(owner !== undefined && producer !== undefined, "nothing to drop");
    const withLegacy = resourcesFile("with-legacy", {
      [owner]: {
        ...production[owner],
        d1: [
          ...production[owner].d1,
          {
            binding: "DB_LEGACY",
            name: "githost-legacy",
            migrationsDir: "migrations/d1-legacy",
          },
        ],
      },
      [producer]: {
        ...production[producer],
        queues: {
          ...production[producer].queues,
          producers: [
            ...production[producer].queues.producers,
            { binding: "LEGACY_Q", queue: "githost-legacy-q" },
          ],
        },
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
        stateOf(st).queues.length > 0,
      "pruned the wrong things",
    );
    assert(
      !/No longer used/.test(selfhost("shrink-after", base).stdout),
      "still listed after pruning",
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
      cfg.signin.oidc.name === "Okta" &&
        cfg.rateLimitNamespaces?.AnonLimiter === "4242",
      "settings lost",
    );
  },
);

// Images.
/** Every container image a Worker declares, its Dockerfile relative to the checkout. */
const images = provisionOf(production).images.map((img) => ({
  ...img,
  dockerfile: join(workerSpec(img.role).dir, img.dockerfile),
}));
await check(
  "image tags: every Dockerfile input is hashed; a change to one changes the tag",
  () => {
    for (const img of images) {
      const df = img.dockerfile;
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
  "the images workflow builds every image the Workers' resources name, tagged by scripts/selfhost/images.ts",
  () => {
    const wf = readFileSync(join(root, ".github/workflows/images.yml"), "utf8");
    for (const img of images) {
      const df = img.dockerfile;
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

// The dry runs' instance files, and the Workers built for an instance: nothing should leave a
// deploy's build lying about.
rmSync(join(root, ".cloudflare/selfhost-dry-run"), {
  recursive: true,
  force: true,
});
for (const w of WORKERS)
  rmSync(join(root, w.dir, ".cloudflare/output"), {
    recursive: true,
    force: true,
  });
if (failures === 0) rmSync(dir, { recursive: true, force: true });
console.log(
  `\nselfhost: ${failures > 0 ? `${failures} failed (logs in ${dir})` : "all passed"} in ${((Date.now() - t0) / 1000).toFixed(0)} s`,
);
process.exit(failures > 0 ? 1 : 0);
