#!/usr/bin/env node
// `node tests/serve/run.mjs`: the owner's contract for `pnpm acceptance:serve`, under conditions
// the other suites don't reach. "ready" means it accepts requests, all of them:
//   1. Cold: with the engine binary gone (cargo must build it again), git operations that need
//      the engine work at the moment "ready" is printed: a push, then a clone.
//   2. A client that blocks its event loop between requests (as scripts/seed-demo.mjs does with
//      synchronous git calls) can reuse its keep-alive socket: the front keeps idle sockets well
//      past Node's 5 s default.
// It starts its own serve on a free port (tests/port.mjs). Node built-ins only.
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { targetDir } from "../../scripts/build.mjs";
import { servePort } from "../port.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = await servePort();
const TOKEN = `serve-test-${process.pid}`;
const tmp = mkdtempSync(join(tmpdir(), "githost-serve-test-"));
let serverPid = null;
const stop = () => {
  if (serverPid) try { process.kill(-serverPid, "SIGTERM"); } catch {}
  serverPid = null;
};
process.on("exit", () => (stop(), rmSync(tmp, { recursive: true, force: true })));
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => process.exit(143));

let failed = 0;
async function check(name, f) {
  try {
    await f();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n  ${String(e.stack ?? e).split("\n").slice(0, 6).join("\n  ")}`);
  }
}
const expect = (ok, what) => {
  if (!ok) throw new Error(what);
};

const BASE = `http://127.0.0.1:${PORT}`;
async function admin(method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
  return JSON.parse(text);
}
const git = (args, cwd) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });

// 1. Cold engine: remove the binary so serve has to build it before the engine can listen.
const engineBin = join(targetDir, "release/githost-engine");
if (existsSync(engineBin)) rmSync(engineBin);

const log = createWriteStream(join(tmp, "serve.log"));
const child = spawn(process.execPath, [join(root, "scripts/serve.mjs")], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), ACCEPTANCE_TOKEN: TOKEN },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
serverPid = child.pid;
child.stderr.pipe(log);
await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("no ready line in 10 min")), 600_000);
  createInterface({ input: child.stdout }).on("line", (l) => {
    log.write(l + "\n");
    if (l.includes("ready")) (clearTimeout(t), resolve());
  });
  child.on("exit", (c) => reject(new Error(`serve exited ${c}:\n${readFileSync(join(tmp, "serve.log"), "utf8").split("\n").slice(-30).join("\n")}`)));
});

// Nothing between "ready" and the first engine-bound request: that's the moment under test.
await check("cold engine: a push and a clone work as soon as ready is printed", async () => {
  const a = await admin("POST", "/acceptance/agents", { name: "cold" });
  const { url } = await admin("POST", "/acceptance/repos", { name: "cold", writers: ["cold"], readers: [] });
  const remote = url.replace("://", `://${a.name}:${encodeURIComponent(a.token)}@`);
  const src = join(tmp, "src");
  git(["init", "-q", src]);
  writeFileSync(join(src, "a.txt"), "cold\n");
  git(["add", "a.txt"], src);
  git(["commit", "-qm", "cold"], src);
  git(["push", "-q", remote, "HEAD:main"], src);
  git(["clone", "-q", remote, join(tmp, "dst")]);
  expect(readFileSync(join(tmp, "dst/a.txt"), "utf8") === "cold\n", "the clone doesn't have the pushed file");
});

// 2. Keep-alive: one fetch opens a socket; a synchronous wait past Node's 5 s default keeps this
// process from seeing a close; the next fetch reuses the socket.
await check("a client blocked for 6 s between requests reuses its connection without a reset", async () => {
  await admin("GET", "/acceptance/repos/cold/log");
  execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 6000)"]);
  await admin("GET", "/acceptance/repos/cold/log");
});

stop();
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
