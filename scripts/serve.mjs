// `pnpm acceptance:serve`: build, start the engine and the CI runner on loopback, start the gateway with
// `wrangler dev` on 127.0.0.1:$PORT, and print a line containing "ready" once it accepts requests.
//
// Environment: PORT (default 8787), ACCEPTANCE_TOKEN (admin bearer token),
// GITHOST_STATE_DIR (default: a fresh temporary directory per run), GITHOST_DEV_CLOCK=1 (demo
// seeding only: enables PUT /api/dev/clock, apps/gateway/src/devclock.ts; off otherwise).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { build } from "./build.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PORT || 8787);
const token = process.env.ACCEPTANCE_TOKEN ?? "";
if (!token) console.error("warning: ACCEPTANCE_TOKEN is not set; /acceptance/* will refuse every request");
// A state directory serve made itself is removed when serve stops: each run stores whole
// repositories, and runs left behind fill the disk. One passed in is the caller's, and kept.
const ownState = !process.env.GITHOST_STATE_DIR;
const state = process.env.GITHOST_STATE_DIR || mkdtempSync(join(tmpdir(), "githost-"));
const removeState = () => {
  if (!ownState) return;
  try {
    rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    log(`could not remove ${state}: ${e.message}`);
  }
};
mkdirSync(state, { recursive: true });
const secret = randomBytes(32).toString("hex");
const log = (s) => process.stderr.write(`[serve] ${s}\n`);
const children = [];

// Each child runs in its own process group (spawned detached), so stopping it stops what it
// started too (wrangler's workerd); otherwise those outlive serve and keep holding the port.
const killGroup = (c, sig) => {
  try {
    process.kill(-c.pid, sig);
  } catch {
    // already gone
  }
};
let stopping = false;
async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) killGroup(c, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (children.some((c) => c.exitCode === null && c.signalCode === null) && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 100));
  for (const c of children) killGroup(c, "SIGKILL");
  removeState();
  process.exit(code);
}
process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));
process.on("SIGHUP", () => shutdown(129));
// Last resort (an uncaught error, process.exit elsewhere): no group outlives serve.
process.on("exit", () => {
  for (const c of children) killGroup(c, "SIGKILL");
  if (!stopping) removeState();
});

/** Forward a child's output to stderr, never letting it say "ready" before we do. */
function forward(stream, prefix) {
  createInterface({ input: stream }).on("line", (l) => process.stderr.write(`${prefix} ${l.replace(/ready/gi, "up")}\n`));
}

// Refuse to start if the port is taken: otherwise whatever holds it would answer our
// readiness probe and we would print "ready" for a host that isn't ours.
await new Promise((resolve) => {
  const probe = createServer();
  probe.once("error", (e) => {
    console.error(`error: 127.0.0.1:${port} is not available (${e.code ?? e.message})`);
    process.exit(1);
  });
  probe.listen(port, "127.0.0.1", () => probe.close(resolve));
});
const runId = randomBytes(16).toString("hex");

log(`building (state in ${state})`);
build();

const engine = spawn(
  join(root, "target/release/githost-engine"),
  ["--listen", "127.0.0.1:0", "--data", join(state, "engine"), "--gateway", `http://127.0.0.1:${port}`],
  { env: { ...process.env, GITHOST_INTERNAL_SECRET: secret }, stdio: ["ignore", "pipe", "pipe"], detached: true },
);
children.push(engine);
engine.on("exit", (c) => (log(`engine exited (${c})`), shutdown(1)));
forward(engine.stderr, "[engine]");
const engineAddr = await new Promise((resolve, reject) => {
  const rl = createInterface({ input: engine.stdout });
  rl.once("line", (l) => {
    const m = /listening on (\S+)/.exec(l);
    m ? resolve(m[1]) : reject(new Error(`engine: ${l}`));
    forward(engine.stdout, "[engine]");
  });
});
log(`engine on ${engineAddr}`);

// The CI runner (crates/runner): another native process on loopback, standing in for the
// Runner Container. RUNNER_URL in the environment means someone else's runner (a test's fake):
// then none is started here.
let runnerUrl = process.env.RUNNER_URL ?? "";
if (!runnerUrl) {
  const runner = spawn(
    join(root, "target/release/githost-runner"),
    ["--listen", "127.0.0.1:0", "--data", join(state, "runner"), "--gateway", `http://127.0.0.1:${port}`],
    { env: { ...process.env, GITHOST_INTERNAL_SECRET: secret }, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  children.push(runner);
  runner.on("exit", (c) => (log(`runner exited (${c})`), shutdown(1)));
  forward(runner.stderr, "[runner]");
  const runnerAddr = await new Promise((resolve, reject) => {
    const rl = createInterface({ input: runner.stdout });
    rl.once("line", (l) => {
      const m = /listening on (\S+)/.exec(l);
      m ? resolve(m[1]) : reject(new Error(`runner: ${l}`));
      forward(runner.stdout, "[runner]");
    });
  });
  runnerUrl = `http://${runnerAddr}`;
}
log(`runner on ${runnerUrl}`);

const wrangler = spawn(
  process.execPath,
  [
    join(root, "apps/gateway/node_modules/wrangler/bin/wrangler.js"),
    "dev",
    // The gateway is the primary Worker; the web UI runs beside it, reached by service binding.
    "-c", "wrangler.jsonc",
    "-c", join(root, "apps/web/dist/server/wrangler.json"),
    "--ip", "127.0.0.1",
    "--port", String(port),
    "--persist-to", join(state, "wrangler"),
    "--show-interactive-dev-session=false",
    "--var", `ACCEPTANCE_TOKEN:${token}`,
    "--var", `INTERNAL_SECRET:${secret}`,
    "--var", `ENGINE_URL:http://${engineAddr}`,
    "--var", `RUNNER_URL:${runnerUrl}`,
    "--var", `RUN_ID:${runId}`,
    "--var", `RUNNER_URL:${process.env.RUNNER_URL ?? ""}`,
    "--var", `PUBLIC_ORIGIN:${process.env.PUBLIC_ORIGIN ?? `http://127.0.0.1:${port}`}`,
    "--var", `STRICT:${process.env.STRICT ?? "0"}`,
    // Demo seeding only (scripts/ui-shots.mjs): lets PUT /api/dev/clock set the time (apps/gateway/src/devclock.ts).
    "--var", `DEV_CLOCK:${process.env.GITHOST_DEV_CLOCK === "1" ? "1" : "0"}`,
    "--var", `SUBREQUEST_BUDGET:${process.env.SUBREQUEST_BUDGET ?? "enforce"}`,
  ],
  {
    cwd: join(root, "apps/gateway"),
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_LOG_PATH: join(state, "wrangler-logs"),
      XDG_CONFIG_HOME: join(state, "config"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  },
);
children.push(wrangler);
wrangler.on("exit", (c) => (log(`wrangler exited (${c})`), shutdown(1)));
forward(wrangler.stdout, "[gateway]");
forward(wrangler.stderr, "[gateway]");

// Ready when our own gateway answers (only it knows this run's id), and a page request has
// gone through it to the web UI's service binding and back: that binding connects after the
// gateway itself starts answering.
const until = async (probe) => {
  for (;;) {
    try {
      if (await probe()) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
};
await until(async () => {
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  return res.ok && (await res.text()).includes(runId);
});
await until(async () => {
  const res = await fetch(`http://127.0.0.1:${port}/signin`, { redirect: "manual" });
  const html = await res.text();
  return res.status < 500 && /<html/i.test(html);
});
console.log(`githost ready on http://127.0.0.1:${port}`);
