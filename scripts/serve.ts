// `pnpm acceptance:serve`: build, start the engine and the CI runner on loopback, start the gateway and
// the web UI in one Miniflare (scripts/workers.ts) on 127.0.0.1:$PORT, and print a line containing
// "ready" once it accepts requests. Nothing stands in front of workerd: the request-body cap is the
// gateway's own (apps/gateway/src/limits.ts), and gh's local hosts are a Worker of serve's
// own beside it (scripts/gh-local.ts).
//
// Environment: PORT (default 8787), ACCEPTANCE_TOKEN (admin bearer token),
// GITHOST_STATE_DIR (default: a fresh temporary directory per run), GITHOST_DEV_CLOCK=1 (demo
// seeding only: enables PUT /api/dev/clock, apps/gateway/src/devclock.ts; off otherwise),
// GITHOST_PREBUILT=<dir> (build nothing; see below).
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { type AddressInfo, createServer, type Server } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  fetch as miniflareFetch,
  type Miniflare,
  type WorkerOptions,
} from "miniflare";
import {
  all,
  buildGatewayAll,
  buildNative,
  buildWeb,
  lock,
  staleBinary,
  stopBuilds,
} from "./build.ts";
import { type Outbound, startWorkers } from "./workers.ts";
import { stripTypeScriptTypes } from "node:module";
import { env } from "./env.ts";
import { vapidKeysIn } from "./vapid-keys.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The gateway's text binding `name`, from the variable `from`; none when that is unset. */
const varIfSet = (name: string, from = name): [string, string][] => {
  const v = env(from);
  return v === undefined ? [] : [[name, v]];
};
const port = Number(env("PORT") ?? 8787);
const token = process.env.ACCEPTANCE_TOKEN ?? "";
if (token === "")
  console.error(
    "warning: ACCEPTANCE_TOKEN is not set; /acceptance/* will refuse every request",
  );
// A state directory serve made itself is removed when serve stops: each run stores whole
// repositories, and runs left behind fill the disk. One passed in is the caller's, and kept.
const givenState = env("GITHOST_STATE_DIR");
const ownState = givenState === undefined;
const state = givenState ?? mkdtempSync(join(tmpdir(), "githost-"));
const removeState = () => {
  if (!ownState) return;
  try {
    rmSync(state, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  } catch (e) {
    log(`could not remove ${state}: ${(e as Error).message}`);
  }
};
mkdirSync(state, { recursive: true });
// The gateway's INTERNAL_SECRET: fresh each start, or the caller's (tests that play the runner's
// side call /internal/ci with it).
const givenSecret = process.env.INTERNAL_SECRET;
const secret =
  givenSecret !== undefined && givenSecret.length >= 32
    ? givenSecret
    : randomBytes(32).toString("hex");
// The runner's own door: derived as the gateway derives it (apps/gateway/src/ci/dispatchtoken.ts).
// The runner never gets INTERNAL_SECRET; its calls carry each dispatch's token.
const runnerSecret = createHmac("sha256", secret)
  .update("githost/ci/runner-inbound/v1")
  .digest("base64url");
// The engine's two keys, derived as the gateway derives them (apps/gateway/src/engine-auth.ts):
// what the gateway's calls to it carry, and the image proxy's. It never gets the secret itself.
const engineSecret = createHmac("sha256", secret)
  .update("githost/engine/inbound/v1")
  .digest("base64url");
const proxyKey = createHmac("sha256", secret)
  .update("githost/image-proxy/v1")
  .digest("hex");
// Signs CI jobs' GITHUB_TOKENs (apps/gateway/src/auth/jobtoken.ts): fresh each start, like the secret.
const jobTokenKeys = JSON.stringify([
  {
    kid: randomBytes(4).toString("hex"),
    key: randomBytes(32).toString("base64"),
  },
]);
// Web Push's VAPID key pair (apps/gateway/src/push/): GITHOST_VAPID_KEYS if given, else one kept
// in the state directory, so a device subscribed before a restart stays subscribed.
const vapidKeys =
  env("GITHOST_VAPID_KEYS") ?? (await vapidKeysIn(join(state, "vapid.json")));
/** The text kept in `file`, made by `make` the first time. */
function keptIn(file: string, make: () => string): string {
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const made = make();
  writeFileSync(file, made + "\n", { mode: 0o600 });
  return made;
}
// CI secrets' keys (apps/gateway/src/ci/at-rest.ts): kept in the state directory, so a secret
// stored before a restart still opens after it.
const ciSecretsKeys = keptIn(join(state, "ci-secrets-keys.json"), () =>
  JSON.stringify([
    {
      kid: randomBytes(4).toString("hex"),
      key: randomBytes(32).toString("base64"),
    },
  ]),
);
const log = (s: string) => process.stderr.write(`[serve] ${s}\n`);
const children: ChildProcess[] = [];

// Each child runs in its own process group (spawned detached), so stopping it stops what it
// started too; otherwise those outlive serve and keep holding the port.
const killGroup = (c: ChildProcess, sig: NodeJS.Signals): void => {
  try {
    process.kill(-c.pid!, sig);
  } catch {
    // already gone
  }
};
/** Is any process of the child's group still alive (the engine, the runner)? */
const groupAlive = (c: ChildProcess): boolean => {
  try {
    process.kill(-c.pid!, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
const anyAlive = () => children.some(groupAlive);
/**
 * Wait (at most `ms`) until no child's group has a process left. The state directory is removed
 * only after this: removing it while the engine or workerd still writes leaves the files they
 * write next behind (engine/r<id>/objects/pack/…).
 */
async function groupsGone(ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (anyAlive() && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 50));
}
/** The same, blocking: for the exit handler, which can't wait on timers. */
function groupsGoneSync(ms: number): void {
  const deadline = Date.now() + ms;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  while (anyAlive() && Date.now() < deadline) Atomics.wait(nap, 0, 0, 20);
}
let stopping = false;
let miniflare: Miniflare | undefined; // the gateway and web UI (scripts/workers.ts), once started
async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  // $PORT first: a caller may start the next serve on it as soon as it has stopped this one.
  stopBuilds();
  // Miniflare's workerd first, so nothing writes the Workers' state once it is gone; then whole
  // groups, not only the direct children. A caller that stops serve gives it ~10 s
  // (tests/battery): 5 + 2 + the removal.
  await miniflare
    ?.dispose()
    .catch((e: unknown) => log(`stopping the Workers: ${String(e)}`));
  for (const c of children) killGroup(c, "SIGTERM");
  await groupsGone(5000);
  for (const c of children) killGroup(c, "SIGKILL");
  await groupsGone(2000);
  if (anyAlive())
    log("a child process outlived SIGKILL; removing the state anyway");
  removeState();
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(130));
process.on("SIGTERM", () => void shutdown(143));
process.on("SIGHUP", () => void shutdown(129));
// Last resort (an uncaught error, process.exit elsewhere): no group outlives serve.
// Removing the state here too, not only at the end of shutdown(): a caller that stops serve and
// exits closes our stderr, the next log line throws EPIPE, and serve exits mid-shutdown; every
// test:api and test:web run left its state directory behind that way.
process.on("exit", () => {
  stopBuilds();
  for (const c of children) killGroup(c, "SIGKILL");
  groupsGoneSync(2000);
  removeState();
});
// A closed stdout or stderr (the caller is gone) must not stop serve before it has cleaned up.
for (const s of [process.stdout, process.stderr]) s.on("error", () => {});

/** Forward a child's output to stderr, never letting it say "ready" before we do. */
function forward(stream: Readable, prefix: string): void {
  createInterface({ input: stream }).on("line", (l) =>
    process.stderr.write(`${prefix} ${l.replace(/ready/gi, "up")}\n`),
  );
}

// $PORT is checked first, and serve refuses to start if it is taken: otherwise whatever holds it
// would answer our readiness probe and we would print "ready" for a host that isn't ours. It stays
// unbound until the Workers are up (Miniflare binds it), so a client that comes early is refused,
// and waits for "ready".
const gatewayPort = port;
await new Promise<void>((resolve) => {
  const probe = createServer();
  probe.once("error", (e: NodeJS.ErrnoException) => {
    console.error(
      `error: 127.0.0.1:${port} is not available (${e.code ?? e.message})`,
    );
    process.exit(1);
  });
  probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
});
const runId = randomBytes(16).toString("hex");

// The engine's and runner's ports are chosen here, before anything is built, so the gateway can
// start (it needs their URLs) while they are still building. A port is free when we pick it; if
// something takes it before the engine binds, the engine exits and so does serve.
// They are held open until all are picked, so they differ. The Workers' port too.
const freePorts = async (n: number): Promise<number[]> => {
  const servers = await Promise.all(
    Array.from(
      { length: n },
      () =>
        new Promise<Server>((resolve, reject) => {
          const s = createServer();
          s.once("error", reject);
          s.listen(0, "127.0.0.1", () => resolve(s));
        }),
    ),
  );
  const ports = servers.map((s) => (s.address() as AddressInfo).port);
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  return ports;
};
// The CI runner (crates/runner): another native process on loopback, standing in for the
// Runner Container. RUNNER_URL in the environment means someone else's runner (a test's fake):
// then none is started here. Ours starts only after "ready", and nothing else waits for it: the
// gateway treats a runner it can't reach as unavailable. Its failing doesn't stop serve.
const ownRunner = env("RUNNER_URL") === undefined;
const [enginePort, runnerPort] = await freePorts(2);
if (enginePort === undefined || runnerPort === undefined)
  throw new Error("freePorts(2) gave fewer than 2 ports");
const engineAddr = `127.0.0.1:${enginePort}`;
const runnerAddr = ownRunner ? `127.0.0.1:${runnerPort}` : "";
const runnerUrl = ownRunner ? `http://${runnerAddr}` : process.env.RUNNER_URL;

/**
 * Start a native service on `addr`; resolves once it says it is listening. A critical one
 * exiting stops serve; any other is only logged. A binary built from other sources than this
 * checkout's (scripts/build.ts staleBinary) is never started: that rejects, so the engine stops
 * serve and the runner runs no jobs, and the log says why. Checked here, where serve first talks to
 * each binary, so GITHOST_PREBUILT copies and a target directory shared with another checkout are
 * checked too. (In production the gateway starts each Container from an image built from the
 * deployed commit: there is no other target directory for it to be stale against.)
 */
function startNative(
  name: string,
  bin: string,
  addr: string,
  data: string,
  { critical, env }: { critical: boolean; env: Record<string, string> },
): Promise<void> {
  const stale = staleBinary(`githost-${name}`, bin);
  if (stale !== null) return Promise.reject(new Error(stale));
  const c = spawn(
    bin,
    // The gateway's /internal door, directly: the engine's bodies come in whole already.
    [
      "--listen",
      addr,
      "--data",
      join(state, data),
      "--gateway",
      `http://127.0.0.1:${gatewayPort}`,
    ],
    {
      env: {
        ...process.env,
        INTERNAL_SECRET: undefined,
        GITHOST_INTERNAL_SECRET: undefined,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  children.push(c);
  forward(c.stderr, `[${name}]`);
  let listening = false;
  return new Promise((resolve, reject) => {
    c.on("exit", (code, sig) => {
      const why = `${name} exited (${sig ?? code})${listening ? "" : ` before listening on ${addr}`}`;
      if (stopping) return;
      if (critical) {
        log(why);
        void shutdown(1);
        return;
      }
      log(`${why}; serving on without it`);
      reject(new Error(why));
    });
    createInterface({ input: c.stdout }).once("line", (l) => {
      listening = /listening on (\S+)/.test(l);
      if (listening) resolve();
      else reject(new Error(`${name}: ${l}`));
      forward(c.stdout, `[${name}]`);
    });
  });
}

const t0 = performance.now();
const since = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;
// GITHOST_PREBUILT=<dir>: build nothing, and read nothing that a build in this checkout rewrites
// but the gateway's Build Output. The engine and runner are <dir>/githost-engine and
// <dir>/githost-runner, the web UI is <dir>/web (a copy of apps/web/.cloudflare), and the gateway
// is apps/gateway/.cloudflare as last built. scripts/gate.ts builds once and starts every suite's
// serves this way, so parallel serves in one checkout neither queue on the build lock nor see
// another suite rebuild the web UI (apps/web's ui.test.ts runs `astro build`).
const prebuilt = env("GITHOST_PREBUILT");
const webDir =
  prebuilt !== undefined ? join(prebuilt, "web") : join(root, "apps/web");
const gatewayDir = join(root, "apps/gateway");
const manifest = (dir: string) =>
  join(dir, ".cloudflare/output/v1/workers/default/worker.config.json");
let binary: Record<string, Promise<string>>,
  native: Promise<void>,
  workers: Promise<void>;
if (prebuilt !== undefined) {
  log(
    `prebuilt: binaries from ${prebuilt}, Workers as built (state in ${state})`,
  );
  const need = [
    join(prebuilt, "githost-engine"),
    manifest(gatewayDir),
    manifest(webDir),
  ];
  const missing = need.filter((p) => !existsSync(p));
  if (missing.length > 0) {
    log(
      `GITHOST_PREBUILT is set but ${missing.join(", ")} is missing: build first (node scripts/build.ts)`,
    );
    await shutdown(1);
  }
  binary = Object.fromEntries(
    ["githost-engine", "githost-runner"].map((n) => [
      n,
      Promise.resolve(join(prebuilt, n)),
    ]),
  );
  native = new Promise(() => {}); // never settles: there is no build to fail
  workers = Promise.resolve();
} else {
  log(`building (state in ${state})`);
  // Build the native services and the Workers in parallel; start each piece as soon as its build is
  // done. "ready" waits for the engine and the gateway, never for the runner.
  const unlock = await lock();
  const built: Record<string, (path: string) => void> = {};
  binary = Object.fromEntries(
    ["githost-engine", "githost-runner"].map((n) => [
      n,
      new Promise<string>((r) => (built[n] = r)),
    ]),
  );
  native = buildNative({
    onBinary: (name, path) => {
      const done = built[name];
      if (done === undefined)
        throw new Error(`cargo built an unexpected binary ${name}`);
      done(path);
    },
  });
  workers = all([buildGatewayAll(), buildWeb()]);
  // The lock is held until every build ends, which for the runner can be after "ready".
  all([native, workers])
    .catch(() => {})
    .finally(unlock);
}
// A binary, or the native build's failure if that comes first. Once the engine is built, a
// failure is the runner's alone.
const nativeBinary = (name: string): Promise<string> => {
  const bin = binary[name];
  if (bin === undefined)
    return Promise.reject(new Error(`no native binary ${name}`));
  return Promise.race([
    bin,
    native.then(() => Promise.reject(new Error(`cargo built no ${name}`))),
  ]);
};
try {
  await all([
    nativeBinary("githost-engine").then(async (bin) => {
      await startNative("engine", bin, engineAddr, "engine", {
        critical: true,
        // Keys derived from the secret, never the secret (apps/gateway/src/engine-auth.ts).
        env: {
          GITHOST_ENGINE_SECRET: engineSecret,
          GITHOST_PROXY_KEY: proxyKey,
        },
      });
      log(`engine on ${engineAddr} (${since()})`);
    }),
    workers.then(() => {
      log(`starting the gateway (${since()})`);
      return startGateway();
    }),
  ]);
} catch (e) {
  log(`failed: ${(e as Error).message}`);
  await shutdown(1);
}

/**
 * A test run's webhook receivers (tests/api/hookserver.ts), only when the run asks for them
 * (GITHOST_TEST_RECEIVERS=1, set by tests/api/run.ts): a fetch to `r<port>.receiver.test` goes to
 * 127.0.0.1:<port>, and every other fetch goes out as asked. The gateway sees a public name, so its
 * SSRF guard stays on and no setting turns it off (hooks/target.ts). `.test` is reserved (RFC
 * 2606): nothing real answers there. Otherwise undefined: the network, as in production.
 */
function testReceivers(): Outbound | undefined {
  if (process.env.GITHOST_TEST_RECEIVERS !== "1") return undefined;
  return async (request) => {
    const url = new URL(request.url);
    const m = /^r(\d{1,5})\.receiver\.test$/.exec(url.hostname);
    if (m?.[1] === undefined) return miniflareFetch(request);
    url.protocol = "http:";
    url.hostname = "127.0.0.1";
    url.port = m[1];
    // The delivery as sent, to the receiver; redirects not followed, as the gateway asks.
    return miniflareFetch(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "manual",
      ...(request.body === null ? {} : { duplex: "half" }),
    });
  };
}

/** The gateway's text bindings: serve's vars and this run's secrets. */
function gatewayText(): Record<string, string> {
  return Object.fromEntries([
    ["ACCEPTANCE_TOKEN", token],
    ["INTERNAL_SECRET", secret],
    ["JOB_TOKEN_KEYS", jobTokenKeys],
    ["CI_SECRETS_KEYS", ciSecretsKeys],
    ["ENGINE_URL", `http://${engineAddr}`],
    ["RUNNER_URL", runnerUrl ?? ""],
    ["RUN_ID", runId],
    ["PUBLIC_ORIGIN", process.env.PUBLIC_ORIGIN ?? `http://127.0.0.1:${port}`],
    // Demo seeding only (scripts/ui-shots.ts): lets PUT /api/dev/clock set the time (apps/gateway/src/devclock.ts).
    ["DEV_CLOCK", process.env.GITHOST_DEV_CLOCK === "1" ? "1" : "0"],
    // test:api's subrequest audit: queue invocations log their subrequests (apps/gateway/src/index.ts).
    ["AUDIT", process.env.GITHOST_AUDIT === "1" ? "1" : "0"],
    ["SUBREQUEST_BUDGET", process.env.SUBREQUEST_BUDGET ?? "enforce"],
    // "0": notifications fire as they arrive, without settling (apps/gateway/src/events/slots.ts); test suites that read them at once.
    ...varIfSet("NOTIFY_SETTLE", "GITHOST_NOTIFY_SETTLE"),
    // Webhook retry delays (seconds, comma-separated); tests shorten them.
    ...varIfSet("HOOK_BACKOFF"),
    // The image proxy's fetches from loopback and private addresses (tests' fixture image servers): refused unless set.
    ...varIfSet("IMAGE_PROXY_PRIVATE_TARGETS"),
    // The connector's client documents and redirects on loopback http (tests only): refused unless set.
    ...varIfSet("OAUTH_CIMD_ALLOW_LOOPBACK"),
    ...varIfSet("CI_MAX_INFLIGHT_DISPATCHES"),
    // The repack merge cap in bytes (apps/gateway/src/packstore.ts; default 4 GiB); the engine reads the same variable.
    ...varIfSet("REPACK_MAX_BYTES", "GITHOST_REPACK_MAX_BYTES"),
    // How old an unlisted pack in R2 must be before the orphan sweep collects it (ms; default a day). Tests only.
    ...varIfSet("ORPHAN_AGE_MS", "GITHOST_ORPHAN_AGE_MS"),
    // Rate limits, tests only (tests/api/limits.ts): JSON overrides of the defaults (apps/gateway/src/accounts/ratelimit.ts). Never in production.
    ...varIfSet("RATE_LIMITS", "GITHOST_RATE_LIMITS"),
    // Sign-in providers (docs/selfhost/signin.md): AUTH_* and ADMIN_CLAIM pass through as given (tests/signin
    // points them at its mock IdP). AUTH_SECRET signs the flow's cookies: fresh each start unless given.
    ["AUTH_SECRET", env("AUTH_SECRET") ?? randomBytes(32).toString("base64")],
    ...Object.entries(process.env).flatMap(([k, v]): [string, string][] =>
      v !== undefined &&
      v !== "" &&
      (/^AUTH_(GITHUB|GOOGLE|OIDC)_[A-Z_]+$/.test(k) || k === "ADMIN_CLAIM")
        ? [[k, v]]
        : [],
    ),
    // Plans and billing (apps/gateway/src/plans, src/billing; docs/selfhost/deploy.md "Plans and limits", "Billing with Stripe"), off unless set: GITHOST_PLANS,
    // GITHOST_STRIPE_SECRET_KEY, … become PLANS, STRIPE_SECRET_KEY, … (tests/billing, scripts/stripe-check.ts).
    // Prefixed, so a STRIPE_SECRET_KEY in someone's shell never turns billing on by accident.
    ...[
      "PLANS",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "STRIPE_PORTAL_CONFIGURATION",
      "STRIPE_API_BASE",
    ].flatMap((k) => varIfSet(k, `GITHOST_${k}`)),
    ...varIfSet("ENGINE_IDLE_MS", "GITHOST_ENGINE_IDLE_MS"),
    // The engine's size classes by object count and pack bytes (apps/gateway/src/engine-size.ts); tests make them tiny.
    ...varIfSet("ENGINE_CLASS_OBJECTS", "GITHOST_ENGINE_CLASS_OBJECTS"),
    ...varIfSet("ENGINE_CLASS_BYTES", "GITHOST_ENGINE_CLASS_BYTES"),
    ["VAPID_KEYS", vapidKeys],
    ...varIfSet("VAPID_SUBJECT", "GITHOST_VAPID_SUBJECT"),
    // Push services besides the browser vendors' (tests' local stand-in, tests/push/service.ts): none unless set.
    ...varIfSet("PUSH_ORIGINS", "GITHOST_PUSH_ORIGINS"),
  ]);
}

/** gh's local hosts (scripts/gh-local.ts): the only requests Miniflare routes past the gateway. */
function ghLocal(): WorkerOptions {
  const source = readFileSync(join(root, "scripts/gh-local.ts"), "utf8");
  return {
    config: {
      name: "githost-gh-local",
      compatibilityDate: "2026-12-01",
      triggers: [
        { type: "fetch", pattern: "github.localhost/*" },
        { type: "fetch", pattern: "api.github.localhost/*" },
      ],
      env: { GATEWAY: { type: "worker", worker: "githost-gateway" } },
      manifest: {
        mainModule: "gh-local.js",
        modules: {
          "gh-local.js": {
            type: "esm",
            contents: stripTypeScriptTypes(source),
          },
        },
      },
    },
  };
}

/**
 * The directory's D1 schema, current before the gateway's port opens: a request sent the moment it
 * accepts (the battery's first) must find it, and the gateway's own sync (/internal/mirror/sync,
 * src/mirror-sync.ts) only runs after the port is up. So the same persisted state is opened once
 * in a Miniflare of its own on a free port, the gateway's files applied as applyD1 applies them
 * (src/d1-schema.ts: each file with its d1_migrations record, in one batch; recorded files
 * skipped), and that Miniflare disposed before the real one starts.
 */
async function migrateDirectory(): Promise<void> {
  // Declared here, not at module scope: serve's main runs before the module's later consts initialize.
  const track =
    "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";
  const mf = await startWorkers({
    workers: [
      { dir: gatewayDir, text: gatewayText() },
      { dir: webDir, text: {} },
      ghLocal(),
    ],
    port: 0,
    persist: join(state, "wrangler", "v3"),
    onLog: () => {},
  });
  try {
    const db = await mf.getD1Database("accounts", "githost-gateway");
    await db.prepare(track).run();
    const done = new Set(
      (
        await db
          .prepare("SELECT name FROM d1_migrations")
          .all<{ name: string }>()
      ).results.map((r) => r.name),
    );
    const dir = join(gatewayDir, "migrations", "d1-accounts");
    const todo = readdirSync(dir)
      .filter((f) => f.endsWith(".sql") && !done.has(f))
      .sort();
    if (todo.length > 0)
      await db.batch(
        todo.flatMap((f) => [
          ...readFileSync(join(dir, f), "utf8")
            .split("\n")
            .filter((l) => !l.trimStart().startsWith("--"))
            .join("\n")
            .split(/;\s*$/m)
            .map((x) => x.trim())
            .filter((x) => x !== "")
            .map((x) => db.prepare(x)),
          db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(f),
        ]),
      );
  } finally {
    await mf.dispose();
  }
}

/**
 * The gateway, with the web UI beside it on its service binding, in one Miniflare in this process
 * (scripts/workers.ts). State goes where `wrangler dev --persist-to <state>/wrangler` kept it
 * before the move to cf (its v3 directory), so an older state directory opens as it was.
 */
async function startGateway(): Promise<void> {
  await migrateDirectory();
  miniflare = await startWorkers({
    workers: [
      { dir: gatewayDir, text: gatewayText(), outbound: testReceivers() },
      { dir: webDir, text: {} },
      ghLocal(),
    ],
    port: gatewayPort,
    persist: join(state, "wrangler", "v3"),
    onLog: (l) =>
      process.stderr.write(`[gateway] ${l.replace(/ready/gi, "up")}\n`),
  });
}

// Ready when our own gateway answers (only it knows this run's id), and a page request has
// gone through it to the web UI's service binding and back: that binding connects after the
// gateway itself starts answering.
const until = async (probe: () => Promise<boolean>): Promise<void> => {
  for (;;) {
    try {
      if (await probe()) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
};
await until(async () => {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/healthz`);
  return res.ok && (await res.text()).includes(runId);
});
await until(async () => {
  const res = await fetch(`http://127.0.0.1:${gatewayPort}/signin`, {
    redirect: "manual",
  });
  const html = await res.text();
  return res.status < 500 && /<html/i.test(html);
});
// The D1 read copies, current before the first request (state from an earlier run or an older
// githost): reads never wake their writer DOs, so wake them here, one bounded drain per call,
// until nothing is pending (POST /internal/mirror/sync, src/internal.ts; the deploy step does the same).
// Within 60 s, or it fails loudly: "ready" over an empty or partial mirror would serve wrong reads.
{
  const deadline = Date.now() + 60_000;
  let last = "no answer";
  for (;;) {
    try {
      const res = await fetch(
        `http://127.0.0.1:${gatewayPort}/internal/mirror/sync`,
        { method: "POST", headers: { "x-githost-secret": secret } },
      );
      const body = res.ok ? ((await res.json()) as { pending?: number }) : null;
      if (body?.pending === 0) break;
      last =
        body !== null
          ? `${body.pending} rows pending`
          : `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`;
    } catch (e) {
      last = (e as Error).message;
    }
    if (Date.now() > deadline) {
      console.error(
        `error: the D1 read copies didn't sync in 60 s (POST /internal/mirror/sync: ${last})`,
      );
      await shutdown(1);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
console.log(`githost ready on http://127.0.0.1:${port}`);

// The runner, after "ready": its build may still be running (cargo builds it beside the engine).
if (ownRunner)
  nativeBinary("githost-runner")
    // GITHOST_RUNNER_ALLOW_UNISOLATED passes through from serve's own environment: never set here.
    // Without it, a runner with no working sandbox runs no jobs and each run says why.
    .then((bin) =>
      startNative("runner", bin, runnerAddr, "runner", {
        critical: false,
        env: { GITHOST_RUNNER_SECRET: runnerSecret },
      }),
    )
    .then(
      () => log(`runner up on ${runnerUrl} (${since()})`),
      (e: Error) =>
        log(`runner not started: ${e.message}; serving on without it`),
    );
