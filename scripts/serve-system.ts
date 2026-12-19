// `pnpm serve:system`, and `pnpm acceptance:serve`: githost as it's deployed (program
// design/worker-config.md). Every Worker in config/workers.ts (less the pending ones) in one
// Miniflare (scripts/system.ts, scripts/workers.ts) on 127.0.0.1:$PORT, web first, with the
// native engine standing in for the engine's Container: EngineDomain forwards to it at ENGINE_URL,
// and it reaches R2 back through the engine Worker's EngineEgress entrypoint on a direct socket
// (as apps/engine/test/engine-domain.test.ts wires it). web takes the port's requests, as it takes
// the instance's host, and hands git's paths to git; api, mcp and auth take their paths by
// Miniflare's routes (config/workers.ts localRoutes), which nothing deploys. Prints a line
// containing "ready" once web answers.
//
// Environment: PORT (default 8787), ACCEPTANCE_TOKEN (admin bearer token), GITHOST_STATE_DIR
// (default: a fresh temporary directory per run, removed when serve stops), PUBLIC_ORIGIN (the origin
// the browser uses, when it isn't http://127.0.0.1:$PORT: docs/selfhost/signin.md, "Locally"),
// GITHOST_PREBUILT=<dir> (build nothing: start from what `node scripts/prebuild.ts <dir>` made),
// GITHOST_TEST_RECEIVERS=1 (auth fetches a test's client documents, and repo delivers a test's webhooks, on loopback by a public name),
// GITHOST_COUNT_SUBREQUESTS=1 (record each invocation's subrequests for tests/system/subrequests.ts),
// ADMIN_CLAIM and AUTH_* (sign-in's providers), GITHOST_PLANS and GITHOST_STRIPE_* (plans and billing),
// GITHOST_CLAUDE_API (Claude's API for auth and the engine; by default a stand-in on loopback,
// scripts/claude-key-stand-in.ts, which takes made-up keys, sk-ant-stand-in-…),
// GITHOST_ENGINE_CLASS_OBJECTS and _BYTES (the engine's classes' first limits, apps/engine/src/engine-size.ts),
// GITHOST_NOTIFY_SETTLE (the inbox's settle waits as a factor of production's, e.g. 0.1),
// GITHOST_AGENT_CONTAINERS=1 (agents run in githost's own containers here too: githostd under Docker,
// scripts/agent-container-host.ts, which says what else it takes).
//
// The CI runner (crates/runner) stands in for each JobDomain's Container the same way: a native
// process on loopback at RUNNER_URL, behind a door secret made fresh each start (RUNNER_SECRET), that
// reports to this origin's /api/runner/ci. RUNNER_URL in the environment means someone else's runner
// (a test's fake): then none is started here. Ours starts after "ready", and its failing doesn't stop
// serve. GITHOST_RUNNER_ALLOW_UNISOLATED passes through from serve's own environment.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { Miniflare } from "miniflare";
import { keysIn } from "../config/keys.ts";
// By path, as config/keys.ts imports lib: the root package doesn't depend on @githost/lib.
import { readPrivateRing } from "../packages/lib/src/claims-sign.ts";
import {
  engineInbound,
  engineProxyKey,
} from "../apps/engine/src/egress-auth.ts";
import {
  buildNative,
  buildWasm,
  lock,
  staleBinary,
  stopBuilds,
} from "./build.ts";
import { env } from "./env.ts";
import { RESOURCES } from "../config/all-resources.ts";
import { LOCAL_ORIGIN } from "../config/resources.ts";
import { type Role, workerSpec } from "../config/workers.ts";
import {
  buildSystem,
  migrateSystem,
  systemProjects,
  systemRoles,
} from "./system.ts";
import { startClaudeKeyStandIn } from "./claude-key-stand-in.ts";
import { copyOutputs, missingFrom } from "./prebuild.ts";
import { vapidKeysIn } from "./vapid-keys.ts";
import { listenFree } from "../tests/port.ts";
import { takeTurn } from "./turns.ts";
import { ghLocalWorker, startWorkers, testReceivers } from "./workers.ts";

const port = Number(env("PORT") ?? 8787);
const token = process.env.ACCEPTANCE_TOKEN ?? "";
if (token === "")
  console.error(
    "warning: ACCEPTANCE_TOKEN is not set; /acceptance/* will refuse every request",
  );
const givenState = env("GITHOST_STATE_DIR");
const state = givenState ?? mkdtempSync(join(tmpdir(), "githost-system-"));
mkdirSync(state, { recursive: true });
const log = (s: string): void => {
  process.stderr.write(`[serve] ${s}\n`);
};
const t0 = performance.now();
const since = (): string => `${((performance.now() - t0) / 1000).toFixed(1)}s`;

// ---- stopping: workerd first, then each child's whole group, then the state ----

const children: ChildProcess[] = [];
let miniflare: Miniflare | undefined;
let stopping = false;

const killGroup = (c: ChildProcess, sig: NodeJS.Signals): void => {
  if (c.pid === undefined) return;
  try {
    process.kill(-c.pid, sig);
  } catch {
    // already gone
  }
};
const groupAlive = (c: ChildProcess): boolean => {
  if (c.pid === undefined) return false;
  try {
    process.kill(-c.pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
};
const anyAlive = (): boolean => children.some(groupAlive);
// The Workers' Build Outputs this serve runs, copied out of the checkout when it built them there,
// so a later build in the checkout (another serve's, a ui test's astro build) can't swap a page or
// the server islands' key out from under this one. Always this run's own: removed when it stops.
let ownBuild: string | undefined;
const removeOwnBuild = (): void => {
  if (ownBuild === undefined) return;
  try {
    rmSync(ownBuild, { recursive: true, force: true });
  } catch (e) {
    log(`could not remove ${ownBuild}: ${String(e)}`);
  }
};
const removeState = (): void => {
  removeOwnBuild();
  if (givenState !== undefined) return;
  try {
    rmSync(state, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  } catch (e) {
    log(`could not remove ${state}: ${String(e)}`);
  }
};

async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  stopBuilds();
  await miniflare
    ?.dispose()
    .catch((e: unknown) => log(`stopping the Workers: ${String(e)}`));
  for (const c of children) killGroup(c, "SIGTERM");
  for (let i = 0; i < 100 && anyAlive(); i++)
    await new Promise((r) => setTimeout(r, 50));
  for (const c of children) killGroup(c, "SIGKILL");
  removeState();
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(130));
process.on("SIGTERM", () => void shutdown(143));
process.on("SIGHUP", () => void shutdown(129));
process.on("exit", () => {
  stopBuilds();
  for (const c of children) killGroup(c, "SIGKILL");
  removeState();
});
for (const s of [process.stdout, process.stderr]) s.on("error", () => {});

/** A child's output on stderr, never saying "ready" before serve does. */
function forward(stream: Readable, prefix: string): void {
  createInterface({ input: stream }).on("line", (l) => {
    process.stderr.write(`${prefix} ${l.replace(/ready/gi, "up")}\n`);
  });
}

// ---- ports: $PORT must be free (else a stranger would answer the probe), and three of our own ----

/** A port this serve holds, listening, until whatever serves on it is about to bind it. */
interface HeldPort {
  port: number;
  /** Stop listening, so the Workers, the engine or the runner can bind it next. */
  free: () => Promise<void>;
}
/**
 * `at` if it's free, else an error; with no `at`, a free port from below the ephemeral range
 * (tests/port.ts says why). Held, not let go: a port checked and closed is anyone's again, and the
 * build, the turn and the Workers' and engine's start-up come between this and its binding, minutes
 * on a busy machine, in which any other serve's pick can take it (as a fixed $PORT was taken from a
 * serve during its 200 s build, 2026-12-17: "Address already in use" from Miniflare). Held, the gap
 * is the moment between `free` and bind.
 */
async function holdPort(at = 0): Promise<HeldPort> {
  // Connections to a held port are closed at once: nothing is served from it.
  const s = createServer((c) => c.destroy());
  const p =
    at === 0
      ? await listenFree(s)
      : await new Promise<number>((resolve, reject) => {
          s.once("error", reject);
          s.listen(at, "127.0.0.1", () => {
            resolve(at);
          });
        });
  let freed: Promise<void> | undefined;
  return {
    port: p,
    free: () => (freed ??= new Promise<void>((r) => s.close(() => r()))),
  };
}
// $PORT is checked, not held: whatever listens on it is taken for the host (tests/battery's "a request
// sent as soon as the port opens, before ready, succeeds"), and a holder would answer first, with a
// reset. The ports below are the serve's own, which nothing reaches before their binder starts.
try {
  await (await holdPort(port)).free();
} catch (e) {
  console.error(
    `error: 127.0.0.1:${String(port)} is not available (${String(e)})`,
  );
  process.exit(1);
}
const engineHeld = await holdPort();
const enginePort = engineHeld.port;
const ownRunner = (process.env.RUNNER_URL ?? "") === "";
const runnerHeld = await holdPort();
const runnerPort = runnerHeld.port;
const runnerUrl = ownRunner
  ? `http://127.0.0.1:${String(runnerPort)}`
  : (process.env.RUNNER_URL ?? "");
const runnerSecret = ownRunner
  ? randomBytes(32).toString("hex")
  : (process.env.RUNNER_SECRET ?? "");
const egressHeld = await holdPort();
const egressPort = egressHeld.port;
// Agents' containers, opt-in (GITHOST_AGENT_CONTAINERS=1): githostd under Docker, standing in for the
// Containers platform (scripts/agent-container-host.ts), reached by ContainerDomain at its host and
// calling back in through the engine's AgentContainerDoor on a direct socket.
const agentContainers = process.env.GITHOST_AGENT_CONTAINERS === "1";
const agentHostHeld = agentContainers ? await holdPort() : undefined;
const agentDoorHeld = agentContainers ? await holdPort() : undefined;
const agentSecret = agentContainers ? randomBytes(32).toString("hex") : "";

// ---- a turn on the machine (scripts/turns.ts), before anything heavy ----

// A test's serve holds its turn while it lives: the load is the test's requests. A serve someone
// keeps open (`pnpm serve:system`, `pnpm acceptance:serve`, a demo) holds one only until it's ready:
// idle, it costs nothing, and holding a turn for hours would take a share of the machine from
// everyone. Serves one process starts share its turn (tests/api's limits and plans hosts). Inside a
// gate's suite the suite holds the turn, and this takes none.
const lifecycle = process.env.npm_lifecycle_event ?? "";
const kept =
  lifecycle === "serve:system" ||
  lifecycle === "acceptance:serve" ||
  lifecycle.startsWith("demo:");
const machineTurn = await takeTurn({
  what: "serve",
  group: `serve-of-${String(process.ppid)}`,
  say: log,
});
for (const [k, v] of Object.entries(machineTurn.env)) process.env[k] = v;

// ---- build: wire.wasm, every Worker, and the native engine ----

const prebuilt = env("GITHOST_PREBUILT");
/** Where the Workers' Build Outputs are served from: the prebuilt directory, or this run's copy. */
let from = prebuilt;
let engineBin: string | undefined;
let runnerBin: string | undefined;
if (prebuilt !== undefined) {
  log(`prebuilt, from ${prebuilt} (state in ${state})`);
  const missing = missingFrom(prebuilt);
  if (missing.length > 0) {
    log(
      `GITHOST_PREBUILT is missing ${missing.join(", ")}: run node scripts/prebuild.ts ${prebuilt}`,
    );
    await shutdown(1);
  }
  engineBin = join(prebuilt, "githost-engine");
  runnerBin = join(prebuilt, "githost-job-runner");
} else await buildHere();

/** Build in the checkout, under its build lock. */
async function buildHere(): Promise<void> {
  log(`building (state in ${state})`);
  const unlock = await lock();
  try {
    await buildWasm();
    await Promise.all([
      buildNative({
        onBinary: (name, path) => {
          if (name === "githost-engine") engineBin = path;
          if (name === "githost-job-runner") runnerBin = path;
        },
      }),
      Promise.resolve().then(() => {
        buildSystem();
      }),
    ]);
    // Copied while the lock is held: one build's whole output, which nothing else writes to.
    ownBuild = mkdtempSync(join(tmpdir(), "githost-build-"));
    copyOutputs(ownBuild);
    from = ownBuild;
  } catch (e) {
    log(`build failed: ${String(e)}`);
    unlock();
    await shutdown(1);
  }
  unlock();
}
if (engineBin === undefined) {
  log("cargo built no githost-engine");
  await shutdown(1);
  process.exit(1);
}
const stale = staleBinary("githost-engine", engineBin);
if (stale !== null) {
  log(stale);
  await shutdown(1);
}
log(`built (${since()})`);

// ---- the Workers, web first, and the engine Worker's egress socket ----

// Kept with the state: sessions, sealed secrets and push subscriptions outlast a restart on it.
const keys = keysIn(join(state, "keys.json"));
// Every var config fills with the local origin (PUBLIC_ORIGIN, mcp's MCP_ORIGIN) names the origin
// this serve answers on, so the URLs the host hands out (a repository's clone url) reach it.
// PUBLIC_ORIGIN names another, for a real sign-in provider that refuses an address (docs/selfhost/signin.md).
const local = `http://127.0.0.1:${String(port)}`;
const origin = env("PUBLIC_ORIGIN") ?? local;
const vars: Partial<Record<Role, Readonly<Record<string, string>>>> = {};
for (const role of systemRoles())
  for (const [name, value] of Object.entries(RESOURCES[role]("local").vars))
    if (value === LOCAL_ORIGIN) vars[role] = { ...vars[role], [name]: origin };
vars.engine = {
  ...vars.engine,
  ENGINE_URL: `http://127.0.0.1:${String(enginePort)}`,
  RUNNER_URL: runnerUrl,
  RUNNER_SECRET: runnerSecret,
  ...(agentHostHeld === undefined
    ? {}
    : {
        AGENT_CONTAINER_HOST: `http://127.0.0.1:${String(agentHostHeld.port)}`,
        AGENT_CONTAINER_SECRET: agentSecret,
      }),
};
// Sign-in (docs/selfhost/signin.md), passed through as serve.ts passes it: ADMIN_CLAIM, each
// provider's AUTH_<P>_CLIENT_ID and _SECRET (auth's <P>_CLIENT_ID and _SECRET), and the provider
// origins auth declares. tests/signin's mock IdP gives them all (scripts/demo-system.ts uses it).
const fromEnv = (name: string): Record<string, string> => {
  const v = process.env[name] ?? "";
  return v === "" ? {} : { [name]: v };
};
const signIn: Record<string, string> = {
  ...fromEnv("ADMIN_CLAIM"),
  ...fromEnv("AUTH_GITHUB_URL"),
  ...fromEnv("AUTH_GITHUB_API_URL"),
  ...fromEnv("AUTH_OIDC_ISSUER"),
  ...fromEnv("AUTH_OIDC_NAME"),
};
for (const p of ["GITHUB", "GOOGLE", "OIDC"])
  for (const part of ["CLIENT_ID", "CLIENT_SECRET"]) {
    const v = process.env[`AUTH_${p}_${part}`] ?? "";
    if (v !== "") signIn[`${p}_${part}`] = v;
  }
// Plans and billing (docs/selfhost/deploy.md), off unless set, for tests/billing and
// scripts/stripe-check.ts. Prefixed, so a STRIPE_SECRET_KEY in someone's shell never turns
// billing on by accident.
const billing: Record<string, string> = {};
for (const name of [
  "PLANS",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_API_BASE",
  "STRIPE_PORTAL_CONFIGURATION",
]) {
  const v = env(`GITHOST_${name}`);
  if (v !== undefined) billing[name] = v;
}
vars.auth = { ...vars.auth, ...signIn, ...billing };
// Claude's API: given, or a stand-in on loopback, so a key can be given and checked with no network.
const claudeApi =
  env("GITHOST_CLAUDE_API") ?? (await startClaudeKeyStandIn()).origin;
vars.auth = { ...vars.auth, CLAUDE_API: claudeApi };
vars.engine = { ...vars.engine, CLAUDE_API: claudeApi };
// The engine's classes (apps/engine/src/engine-size.ts), smaller to be crossed: tests/api/engine-size.ts.
for (const name of ["ENGINE_CLASS_OBJECTS", "ENGINE_CLASS_BYTES"]) {
  const v = env(`GITHOST_${name}`);
  if (v !== undefined) vars.engine = { ...vars.engine, [name]: v };
}
// Web Push's VAPID pair (docs/selfhost/push.md): GITHOST_VAPID_KEYS if given, else one kept in the
// state directory, so a device subscribed before a restart stays subscribed. repo signs with the
// pair; api and web hand browsers its public half, so push reads as on.
const vapidKeys =
  env("GITHOST_VAPID_KEYS") ?? (await vapidKeysIn(join(state, "vapid.json")));
const vapidPublicKey = (JSON.parse(vapidKeys) as { publicKey: string })
  .publicKey;
vars.repo = { ...vars.repo, VAPID_KEYS: vapidKeys };
// The inbox's settle waits as a factor of production's (repo's NOTIFY_SETTLE), for suites that wait
// on what settles: tests/api runs at a tenth.
const notifySettle = env("GITHOST_NOTIFY_SETTLE");
if (notifySettle !== undefined && notifySettle !== "")
  vars.repo = { ...vars.repo, NOTIFY_SETTLE: notifySettle };
// A stand-in push service's origin (tests/push/service.ts), beside the browser vendors'.
const pushOrigins = env("GITHOST_PUSH_ORIGINS");
if (pushOrigins !== undefined)
  vars.repo = { ...vars.repo, PUSH_ORIGINS: pushOrigins };
vars.api = { ...vars.api, VAPID_PUBLIC_KEY: vapidPublicKey };
vars.web = { ...vars.web, VAPID_PUBLIC_KEY: vapidPublicKey };
const projects = systemProjects({
  acceptanceToken: token,
  keys,
  vars,
  from,
}).map((p) =>
  p.dir.endsWith("/apps/engine")
    ? {
        ...p,
        dev: {
          unsafeDirectSockets: [
            {
              host: "127.0.0.1",
              port: egressPort,
              entrypoint: "EngineEgress",
            },
            ...(agentDoorHeld === undefined
              ? []
              : [
                  {
                    host: "127.0.0.1",
                    port: agentDoorHeld.port,
                    entrypoint: "AgentContainerDoor",
                  },
                ]),
          ],
        },
      }
    : p.dir.endsWith("/apps/auth") || p.dir.endsWith("/apps/repo")
      ? { ...p, outbound: testReceivers() }
      : p,
);
try {
  await egressHeld.free();
  await agentDoorHeld?.free();
  miniflare = await startWorkers({
    // gh's local hosts last: the first Worker takes what no route does (tests/gh, tests/serve).
    workers: [
      ...projects,
      ghLocalWorker({
        GATEWAY: "githost-web",
        API: "githost-api",
        AUTH: {
          worker: "githost-auth",
          patterns: workerSpec("auth").apex ?? [],
        },
      }),
    ],
    port,
    persist: join(state, "workers"),
    onLog: (l) => {
      process.stderr.write(`[workers] ${l.replace(/ready/gi, "up")}\n`);
    },
    count: env("GITHOST_COUNT_SUBREQUESTS") === "1",
  });
} catch (e) {
  log(`the Workers didn't start: ${String(e)}`);
  await shutdown(1);
}
log(`Workers up (${since()})`);

// Each D1 a system Worker owns, migrated as a deploy migrates it: a local D1 starts empty.
try {
  if (miniflare !== undefined) await migrateSystem(miniflare, log);
} catch (e) {
  log(`migrating the D1 databases failed: ${String(e)}`);
  await shutdown(1);
}

// ---- the native engine, standing in for the Container ----

const engineRing = keys.service.engine;
if (engineRing === undefined) throw new Error("no engine service ring");
// The secrets the Container's credentials derive from, as EngineDomain derives them. Derived here,
// not imported: engineSecrets lives in engine-domain.ts, which imports cloudflare:workers, so Node
// can't load it.
const secrets = readPrivateRing("SERVICE_KEYS", engineRing).map(
  (e) => `${e.kid}:${e.d}`,
);
const engineEnv = {
  ...process.env,
  GITHOST_ENGINE_SECRET: await engineInbound(secrets),
  GITHOST_PROXY_KEY: await engineProxyKey(secrets),
};
const engineData = join(state, "engine");
/** The engine as a Container starts it: a fresh process. Its exit ends the serve, unless it's being restarted. */
function startEngine(bin: string): ChildProcess {
  const child = spawn(
    bin,
    [
      "--listen",
      `127.0.0.1:${String(enginePort)}`,
      "--data",
      engineData,
      "--gateway",
      `http://127.0.0.1:${String(egressPort)}`,
    ],
    { env: engineEnv, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  children.push(child);
  forward(child.stdout, "[engine]");
  forward(child.stderr, "[engine]");
  child.on("exit", (code, sig) => {
    if (stopping || restarting) return;
    log(`engine exited (${String(sig ?? code)})`);
    void shutdown(1);
  });
  return child;
}
await engineHeld.free();
let engine = startEngine(engineBin);
let restarting = false;
/**
 * SIGUSR2: the engine cold, as a Container is after a deploy or a sleep: the process is killed, its
 * disk emptied, and a new one started; `engine restarted cold` on stdout once it answers. What a cold
 * engine does first (filling from stored packs) is then what the next request exercises
 * (tests/system/fetch-matrix.test.ts).
 */
process.on("SIGUSR2", () => {
  if (restarting || stopping || engineBin === undefined) return;
  const bin = engineBin;
  restarting = true;
  void (async () => {
    const old = engine;
    const gone = new Promise((r) => old.once("exit", r));
    killGroup(old, "SIGKILL");
    await gone;
    children.splice(children.indexOf(old), 1);
    rmSync(engineData, { recursive: true, force: true });
    engine = startEngine(bin);
    restarting = false;
    await until(
      "the engine",
      async () =>
        (await fetch(`http://127.0.0.1:${String(enginePort)}/health`)).ok,
    );
    console.log("engine restarted cold");
  })();
});

const until = async (
  what: string,
  probe: () => Promise<boolean>,
): Promise<void> => {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      if (await probe()) return;
    } catch {
      // not answering yet
    }
    if (Date.now() > deadline) {
      log(`${what} didn't answer in 120 s`);
      await shutdown(1);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
};
await until(
  "the engine",
  async () => (await fetch(`http://127.0.0.1:${String(enginePort)}/health`)).ok,
);
log(`engine on 127.0.0.1:${String(enginePort)} (${since()})`);
await until(
  "web",
  async () => (await fetch(`http://127.0.0.1:${String(port)}/healthz`)).ok,
);
console.log(`githost ready on http://127.0.0.1:${String(port)}`);
if (kept) machineTurn.release();

// ---- agents' containers under Docker (GITHOST_AGENT_CONTAINERS=1), after "ready" ----

if (agentHostHeld !== undefined && agentDoorHeld !== undefined) {
  await agentHostHeld.free();
  const host = spawn(
    process.execPath,
    [
      join(import.meta.dirname, "agent-container-host.ts"),
      "--listen",
      `127.0.0.1:${String(agentHostHeld.port)}`,
      "--door",
      `http://127.0.0.1:${String(agentDoorHeld.port)}`,
    ],
    {
      env: { ...process.env, AGENT_CONTAINER_SECRET: agentSecret },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  children.push(host);
  forward(host.stdout, "[agent-containers]");
  forward(host.stderr, "[agent-containers]");
  host.on("exit", (code, sig) => {
    if (!stopping) log(`agent container host exited (${String(sig ?? code)})`);
  });
}

// ---- the native runner, standing in for each job's Container, after "ready" ----

// The runner's port, held for it, goes back unless the runner starts below (it then binds it).
if (!ownRunner) await runnerHeld.free();
if (ownRunner) {
  const why =
    runnerBin === undefined
      ? "cargo built no githost-job-runner"
      : staleBinary("githost-job-runner", runnerBin);
  if (why !== null || runnerBin === undefined) {
    await runnerHeld.free();
    log(`runner not started: ${why ?? "no binary"}; serving on without it`);
  } else {
    await runnerHeld.free();
    const runner = spawn(
      runnerBin,
      [
        "--listen",
        `127.0.0.1:${String(runnerPort)}`,
        "--data",
        join(state, "runner"),
        "--gateway",
        local,
      ],
      {
        env: { ...process.env, GITHOST_RUNNER_SECRET: runnerSecret },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    );
    children.push(runner);
    forward(runner.stdout, "[runner]");
    forward(runner.stderr, "[runner]");
    runner.on("exit", (code, sig) => {
      if (!stopping) log(`runner exited (${String(sig ?? code)})`);
    });
    log(`runner on ${runnerUrl}`);
  }
}
