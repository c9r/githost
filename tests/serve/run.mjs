#!/usr/bin/env node
// `node tests/serve/run.mjs`: the owner's contract for `pnpm acceptance:serve`, under conditions
// the other suites don't reach. "ready" means it accepts requests, all of them:
//   1. Cold: with the engine binary gone (cargo must build it again), git operations that need
//      the engine work at the moment "ready" is printed: a push, then a clone.
//   2. A client that blocks its event loop between requests (as scripts/seed-demo.mjs does with
//      synchronous git calls) can reuse its keep-alive socket: the front keeps idle sockets well
//      past Node's 5 s default.
//   3. gh's local transport (scripts/front.mjs, docs/API.md "gh"): an absolute-form request for
//      api.github.localhost is the same as /api/v3; any other host, and CONNECT, get 403.
//   4. An engine built from other sources (scripts/build.mjs staleBinary) is refused: serve exits
//      and says to rebuild, rather than serving code that isn't this checkout's.
// It starts its own serve on a free port (tests/port.mjs). Node built-ins only.
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
let cold = null;
await check("cold engine: a push and a clone work as soon as ready is printed", async () => {
  const a = (cold = await admin("POST", "/acceptance/agents", { name: "cold" }));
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

// 3. As gh sends with HTTP_PROXY=<front> and GH_HOST=github.localhost: absolute-form targets.
const raw = (method, path, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("connect", (res, socket) => (socket.destroy(), resolve({ status: res.statusCode, body: "" })));
    req.on("error", reject);
    req.end();
  });
await check("front: absolute-form api.github.localhost is /api/v3; other hosts and CONNECT get 403", async () => {
  expect(cold, "needs check 1's agent");
  const auth = { authorization: `token ${cold.token}` };
  const direct = await raw("GET", "/api/v3/repos/acceptance/cold", auth);
  expect(direct.status === 200, `direct: ${direct.status} ${direct.body}`);
  const proxied = await raw("GET", "http://api.github.localhost/repos/acceptance/cold", { ...auth, host: "api.github.localhost" });
  expect(proxied.status === 200 && proxied.body === direct.body, `proxied: ${proxied.status} ${proxied.body.slice(0, 200)}`);
  const refs = await raw("GET", "http://github.localhost/acceptance/cold.git/info/refs?service=git-upload-pack", {
    authorization: `Basic ${btoa(`${cold.name}:${cold.token}`)}`,
    host: "github.localhost",
  });
  expect(refs.status === 200 && refs.body.includes("git-upload-pack"), `git via github.localhost: ${refs.status}`);
  for (const target of ["http://example.com/", "http://127.0.0.2/api/v3/user", "https://api.github.localhost/user", "http://api.github.localhost:8080/user"]) {
    const r = await raw("GET", target, { ...auth, host: new URL(target).host });
    expect(r.status === 403, `${target}: ${r.status}, want 403`);
  }
  const connect = await raw("CONNECT", "example.com:443", { host: "example.com:443" }).catch((e) => ({ status: e.code }));
  expect(connect.status === 403, `CONNECT: ${connect.status}, want 403`);
});

stop();

// 4. A stale engine: GITHOST_PREBUILT with an engine that reports another source hash. serve must
// exit before starting it (no "ready"), saying why.
await check("an engine built from other sources is refused: serve exits and says to rebuild", async () => {
  const pre = join(tmp, "prebuilt");
  mkdirSync(pre);
  const fake = join(pre, "githost-engine");
  writeFileSync(fake, "#!/bin/sh\necho src-000000000000000000000000\n");
  chmodSync(fake, 0o755);
  symlinkSync(join(root, "apps/web/dist"), join(pre, "web"));
  const c = spawn(process.execPath, [join(root, "scripts/serve.mjs")], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), ACCEPTANCE_TOKEN: TOKEN, GITHOST_PREBUILT: pre },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  serverPid = c.pid;
  let out = "";
  c.stdout.on("data", (d) => (out += d));
  c.stderr.on("data", (d) => (out += d));
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => resolve("timeout"), 60_000);
    c.on("exit", (code) => (clearTimeout(t), resolve(code)));
  });
  serverPid = null;
  if (code === "timeout") try { process.kill(-c.pid, "SIGTERM"); } catch {}
  expect(code !== 0 && code !== "timeout", `serve exit: ${code}\n${out.slice(-2000)}`);
  expect(!/githost ready on/.test(out), `serve printed ready:\n${out.slice(-2000)}`);
  expect(/githost-engine built from other sources \(.* is src-0{24}, this checkout is src-[0-9a-f]{24}\): rebuild \(pnpm build\)/.test(out), `no rebuild message:\n${out.slice(-2000)}`);
});

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
