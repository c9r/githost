#!/usr/bin/env node
// `node tests/serve/run.ts`: what `pnpm serve:system` promises, under conditions
// the other suites don't reach. "ready" means it accepts requests, all of them:
//   1. Cold: with the engine binary gone (cargo must build it again), git operations that need
//      the engine work at the moment "ready" is printed: a push, then a clone.
//   2. A client that blocks its event loop between requests (as scripts/seed-demo.ts does with
//      synchronous git calls) can reuse its keep-alive socket: workerd keeps idle sockets well
//      past Node's 5 s default.
//   3. gh's local hosts (scripts/gh-local.ts, docs/api/gh.md "gh"): an absolute-form request for
//      api.github.localhost is the same as /api/v3, and github.localhost serves git; gh-local
//      refuses those hosts on another port.
//   4. Nothing reloads: changing a Worker's source and the web UI's assets mid-run reloads
//      nothing, and every request in flight is answered.
//   4b. Another build in the checkout (its web Build Output gone mid-run) leaves /docs and its
//      header island answering: serve runs its own copy of what it built.
//   5. An engine built from other sources (scripts/build.ts staleBinary) is refused: serve exits
//      and says to rebuild, rather than serving code that isn't this checkout's.
//   6. Nothing watches: no process of the serve opens a file watcher (checked before 5, while the
//      first serve still runs).
//   7. Connections don't grow with requests: N and then 2N more requests, each reaching a Durable
//      Object, leave the serve's sockets as they were and send nothing to Node per request.
// It starts its own serve on a free port (tests/port.ts). Node built-ins only.
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { lock, targetDir } from "../../scripts/build.ts";
import { servePort } from "../port.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = await servePort();
const TOKEN = `serve-test-${process.pid}`;
const tmp = mkdtempSync(join(tmpdir(), "githost-serve-test-"));
let serverPid: number | undefined;
const stop = () => {
  if (serverPid !== undefined)
    try {
      process.kill(-serverPid, "SIGTERM");
    } catch {}
  serverPid = undefined;
};
process.on(
  "exit",
  () => (stop(), rmSync(tmp, { recursive: true, force: true })),
);
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(s, () => process.exit(143));

let failed = 0;
async function check(name: string, f: () => void | Promise<void>) {
  try {
    await f();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(
      `FAIL ${name}\n  ${String((e as Error).stack ?? e)
        .split("\n")
        .slice(0, 6)
        .join("\n  ")}`,
    );
  }
}
function expect(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Error(what);
}

const BASE = `http://127.0.0.1:${PORT}`;
async function admin<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
  return JSON.parse(text) as T;
}
const git = (args: string[], cwd?: string) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );

// 1. Cold engine: remove the binary so serve has to build it before the engine can listen.
const engineBin = join(targetDir, "release/githost-engine");
if (existsSync(engineBin)) rmSync(engineBin);

const log = createWriteStream(join(tmp, "serve.log"));
const watchTrace = join(tmp, "watches");
const loopbackTrace = join(tmp, "loopback");
const child = spawn(process.execPath, [join(root, "scripts/serve-system.ts")], {
  cwd: root,
  // The bin cache off and nothing prebuilt: cargo must build the engine, which is what this checks.
  env: {
    ...process.env,
    GITHOST_PREBUILT: "",
    PORT: String(PORT),
    ACCEPTANCE_TOKEN: TOKEN,
    GITHOST_BIN_CACHE: "off",
    // Every Node process of the serve notes each file watcher it opens (check 6).
    NODE_OPTIONS:
      `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(join(root, "tests/serve/watch-trace.ts"))} --import ${JSON.stringify(join(root, "tests/serve/loopback-trace.ts"))}`.trim(),
    GITHOST_WATCH_TRACE: watchTrace,
    // Every request Miniflare's loopback server receives, by type (check 7).
    GITHOST_LOOPBACK_TRACE: loopbackTrace,
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
serverPid = child.pid;
child.stderr.pipe(log);
/** The serve's last lines, for a failure to say where it got to. */
const serveTail = (): string =>
  readFileSync(join(tmp, "serve.log"), "utf8")
    .split("\n")
    .slice(-30)
    .join("\n");
// A serve that says nothing for STALL is stuck. Not a deadline on "ready": the cold build before it
// (cargo, release) takes what the machine gives it, minutes alone and many more beside a gate's
// other suites and other agents' gates (a 10-minute deadline failed so, 2026-12-17, at a load
// average near 400 on 10 cores). Cargo prints as each crate finishes, but nothing while one
// compiles, and the engine's own crate, alone and under that load, can take a quarter of an hour.
const STALL = 30 * 60_000;
let heard = Date.now();
child.stderr.on("data", () => (heard = Date.now()));
await new Promise<void>((resolve, reject) => {
  const t = setInterval(() => {
    if (Date.now() - heard > STALL) {
      clearInterval(t);
      reject(
        new Error(
          `no ready line, and nothing from serve for ${STALL / 60_000} min:\n${serveTail()}`,
        ),
      );
    }
  }, 5_000);
  createInterface({ input: child.stdout }).on("line", (l) => {
    heard = Date.now();
    log.write(l + "\n");
    if (l.includes("ready")) {
      clearInterval(t);
      resolve();
    }
  });
  child.on("exit", (c) =>
    reject(new Error(`serve exited ${c}:\n${serveTail()}`)),
  );
});

// Nothing between "ready" and the first engine-bound request: that's the moment under test.
/** An agent made through POST /acceptance/agents. */
interface Agent {
  name: string;
  token: string;
}
/** An acceptance agent's login: its owner is the acceptance interface's own account. */
const loginOf = (a: Agent) => `acceptance-agents/${a.name}`;
let cold: Agent | undefined;
await check(
  "cold engine: a push and a clone work as soon as ready is printed",
  async () => {
    const a = (cold = await admin<Agent>("POST", "/acceptance/agents", {
      name: "cold",
    }));
    const { url } = await admin<{ url: string }>("POST", "/acceptance/repos", {
      name: "cold",
      writers: ["cold"],
      readers: [],
    });
    const remote = url.replace(
      "://",
      `://${encodeURIComponent(loginOf(a))}:${encodeURIComponent(a.token)}@`,
    );
    const src = join(tmp, "src");
    git(["init", "-q", src]);
    writeFileSync(join(src, "a.txt"), "cold\n");
    git(["add", "a.txt"], src);
    git(["commit", "-qm", "cold"], src);
    git(["push", "-q", remote, "HEAD:main"], src);
    git(["clone", "-q", remote, join(tmp, "dst")]);
    expect(
      readFileSync(join(tmp, "dst/a.txt"), "utf8") === "cold\n",
      "the clone doesn't have the pushed file",
    );
  },
);

// 2. Keep-alive: one fetch opens a socket; a synchronous wait past Node's 5 s default keeps this
// process from seeing a close; the next fetch reuses the socket.
await check(
  "a client blocked for 6 s between requests reuses its connection without a reset",
  async () => {
    await admin("GET", "/acceptance/repos/cold/log");
    execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 6000)"]);
    await admin("GET", "/acceptance/repos/cold/log");
  },
);

// 3. As gh sends with HTTP_PROXY=<serve> and GH_HOST=github.localhost: absolute-form targets.
/** A response seen by `raw`: its status (or a connection error's code) and body. */
interface Raw {
  status: number | string | undefined;
  body: string;
}
const raw = (
  method: string,
  path: string,
  headers: Record<string, string> = {},
) =>
  new Promise<Raw>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, method, path, headers, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on(
      "connect",
      (res, socket) => (
        socket.destroy(),
        resolve({ status: res.statusCode, body: "" })
      ),
    );
    req.on("error", reject);
    req.end();
  });
await check(
  "gh-local: absolute-form api.github.localhost is /api/v3, github.localhost serves git; another port gets 403",
  async () => {
    expect(cold !== undefined, "needs check 1's agent");
    const auth = { authorization: `token ${cold.token}` };
    const direct = await raw("GET", "/api/v3/repos/acceptance/cold", auth);
    expect(direct.status === 200, `direct: ${direct.status} ${direct.body}`);
    const proxied = await raw(
      "GET",
      "http://api.github.localhost/repos/acceptance/cold",
      { ...auth, host: "api.github.localhost" },
    );
    expect(
      proxied.status === 200 && proxied.body === direct.body,
      `proxied: ${proxied.status} ${proxied.body.slice(0, 200)}`,
    );
    const refs = await raw(
      "GET",
      "http://github.localhost/acceptance/cold.git/info/refs?service=git-upload-pack",
      {
        authorization: `Basic ${btoa(`${loginOf(cold)}:${cold.token}`)}`,
        host: "github.localhost",
      },
    );
    expect(
      refs.status === 200 && refs.body.includes("git-upload-pack"),
      `git via github.localhost: ${refs.status}`,
    );
    // Other hosts aren't gh-local's: Miniflare routes them to web, which answers them as
    // production would (tests/gh covers what gh itself sees). A port gh never uses is refused.
    // (An https absolute-form target isn't checked: workerd takes it over this plain listener as
    // the same http URL, so gh-local never sees the scheme.)
    for (const target of ["http://api.github.localhost:8080/user"]) {
      const r = await raw("GET", target, {
        ...auth,
        host: new URL(target).host,
      });
      expect(r.status === 403, `${target}: ${r.status}, want 403`);
    }
  },
);

// 4. No reload: serve serves one build for its whole life. A change to a Worker's source or the
// web UI's assets directory reloads nothing, and no request in flight meets a reload (a reloading
// dev server answers a POST it was forwarding with 503). The source is put back however this
// process ends.
const watchedSource = join(root, "apps/api/src/service.ts");
const sourceWas = readFileSync(watchedSource, "utf8");
// The web UI's static assets, as its Build Output has them.
const assetProbe = join(
  root,
  `apps/web/.cloudflare/output/v1/workers/default/assets/serve-test-${process.pid}.txt`,
);
const putBack = () => {
  if (readFileSync(watchedSource, "utf8") !== sourceWas)
    writeFileSync(watchedSource, sourceWas);
  rmSync(assetProbe, { force: true });
};
process.on("exit", putBack);
await check(
  "no reload: changing a source and the assets reloads nothing, and every request in flight is answered",
  async () => {
    const statuses = new Map<number, number>();
    let writing = true;
    // A POST that api answers itself: a name no agent may have is a 400.
    const client = async () => {
      while (writing) {
        const r = await fetch(`${BASE}/acceptance/agents`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "not a name" }),
        });
        await r.arrayBuffer();
        statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
      }
    };
    const clients = Array.from({ length: 8 }, client);
    // Stops the clients however the check ends: a throw below mustn't leave them requesting a
    // serve that's about to stop.
    const errors: string[] = [];
    const settled = async () => {
      writing = false;
      for (const r of await Promise.allSettled(clients))
        if (r.status === "rejected") errors.push(String(r.reason));
    };
    // A watcher that polls sees a change in about 2 s; each phase waits well past that.
    const phase = () => new Promise((r) => setTimeout(r, 8_000));
    // A build that read the source now would bundle the change: the checkout's build lock keeps
    // every build waiting until it's back.
    try {
      const unlock = await lock();
      try {
        writeFileSync(
          watchedSource,
          `${sourceWas}\n// tests/serve: no reload\n`,
        );
        writeFileSync(assetProbe, "tests/serve: no reload\n");
        await phase();
        putBack();
      } finally {
        unlock();
      }
      await phase();
    } finally {
      await settled();
    }
    expect(
      errors.length === 0,
      `a request in flight failed: ${errors.slice(0, 3).join("; ")}`,
    );
    const reloads = readFileSync(join(tmp, "serve.log"), "utf8")
      .split("\n")
      .filter((l) => /Reloading local server/.test(l));
    expect(reloads.length === 0, `serve reloaded:\n${reloads.join("\n")}`);
    const seen = JSON.stringify(Object.fromEntries(statuses));
    expect(
      statuses.size === 1 && (statuses.get(400) ?? 0) > 0,
      `POST /acceptance/agents with a bad name: ${seen}, want only 400`,
    );
  },
);

// 4b. Another build in the checkout leaves this serve whole. A second serve, `pnpm demo:team` or a ui
// test's `astro build` rebuilds apps/web/.cloudflare/output while this one runs; a serve that read
// its assets from there lost the prerendered /docs mid-run (a 500) and was handed pages whose server
// islands carry another build's key (a 400): team-pages' web suite beside its demo:team, 2026-12-17.
// So: under the build lock, as a build holds it, the checkout's web Build Output goes away, and
// /docs, a page under it and its header island still answer.
await check(
  "another build in the checkout: with its web Build Output gone mid-run, /docs and its header island still answer",
  async () => {
    const out = join(root, "apps/web/.cloudflare/output");
    const aside = `${out}.serve-test-${process.pid}`;
    const unlock = await lock();
    const restore = () => {
      if (existsSync(aside)) {
        rmSync(out, { recursive: true, force: true });
        renameSync(aside, out);
      }
    };
    process.on("exit", restore);
    try {
      renameSync(out, aside);
      for (const path of ["/docs", "/docs/api/auth"]) {
        const r = await fetch(`${BASE}${path}`);
        const html = await r.text();
        expect(
          r.status === 200 && /<h1[ >]/.test(html),
          `${path} with the checkout's web build gone: ${r.status}`,
        );
        if (path !== "/docs") continue;
        const island = /fetch\("(\/_server-islands\/DocsHeader\?[^"]+)"/.exec(
          html,
        )?.[1];
        expect(island !== undefined, "no header island on /docs");
        const h = await fetch(`${BASE}${island}`);
        await h.arrayBuffer();
        expect(h.status === 200, `/docs's header island: ${h.status}`);
      }
    } finally {
      restore();
      process.off("exit", restore);
      unlock();
    }
  },
);

// 7. Connections don't grow with requests. A serve whose connections grew with what it handled ran
// the machine out of loopback ports in long suites, twice: wrangler's dev proxy logged each request
// to Node, and its devtools inspector forwarded each console line to Node, each over a loopback
// connection of its own. So: requests that reach a Durable Object, N and then
// 2N more; the serve's processes' TCP sockets stay as
// they were, nothing piles up in CLOSE_WAIT, and Miniflare's loopback server hears nothing per request.
await check(
  "connections stay flat: N and then 2N more requests leave the serve's sockets as they were",
  async () => {
    /** lsof's lines, with what it found when one of its lists is empty (it exits 1 then). */
    const lsof = (args: string[]): string[][] => {
      let out = "";
      try {
        out = execFileSync("lsof", ["-nP", ...args], {
          encoding: "utf8",
          maxBuffer: 1 << 28,
        });
      } catch (e) {
        const o = (e as { stdout?: string }).stdout;
        out = typeof o === "string" ? o : "";
      }
      return out
        .split("\n")
        .slice(1)
        .map((l) => l.trim().split(/\s+/))
        .filter((f) => f.length > 2);
    };
    /** Whether a process's parent chain reaches the serve, given each process's parent. */
    const under = (parent: Map<string, string>, pid: string): boolean => {
      let p: string | undefined = pid;
      for (let i = 0; p !== undefined && i < 16; i++, p = parent.get(p))
        if (p === String(serverPid)) return true;
      return false;
    };
    /** TCP states as lsof names them, by /proc/net/tcp's hex code. */
    const TCP_STATES: Readonly<Record<string, string>> = {
      "01": "ESTABLISHED",
      "02": "SYN_SENT",
      "03": "SYN_RECV",
      "04": "FIN_WAIT1",
      "05": "FIN_WAIT2",
      "06": "TIME_WAIT",
      "07": "CLOSED",
      "08": "CLOSE_WAIT",
      "09": "LAST_ACK",
      "0A": "LISTEN",
      "0B": "CLOSING",
    };
    /**
     * The serve's processes' TCP sockets by state, read from /proc where there is one (Linux). lsof isn't on
     * every machine the gate runs on: where it's missing, the check saw no sockets at all and failed as "no
     * workerd among the serve's processes' sockets ()" (main's gate, 2026-12-17). Each process's open sockets
     * (/proc/<pid>/fd, socket:[inode]) are matched to /proc/net/tcp{,6}'s states by inode.
     */
    const procSockets = (): {
      states: Map<string, number>;
      commands: Set<string>;
    } => {
      const stateOf = new Map<string, string>();
      for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
        if (!existsSync(table)) continue;
        for (const line of readFileSync(table, "utf8").split("\n").slice(1)) {
          const f = line.trim().split(/\s+/);
          const inode = f[9];
          const st = f[3];
          if (inode === undefined || st === undefined) continue;
          stateOf.set(inode, TCP_STATES[st.toUpperCase()] ?? "?");
        }
      }
      const parent = new Map<string, string>();
      const comm = new Map<string, string>();
      const pids = readdirSync("/proc").filter((d) => /^\d+$/.test(d));
      for (const pid of pids) {
        try {
          const status = readFileSync(`/proc/${pid}/status`, "utf8");
          const ppid = /^PPid:\s+(\d+)/m.exec(status)?.[1];
          if (ppid !== undefined) parent.set(pid, ppid);
          comm.set(pid, /^Name:\s+(.+)$/m.exec(status)?.[1]?.trim() ?? "?");
        } catch {
          // gone meanwhile
        }
      }
      const states = new Map<string, number>();
      const commands = new Set<string>();
      for (const pid of pids) {
        if (!under(parent, pid)) continue;
        let fds: string[] = [];
        try {
          fds = readdirSync(`/proc/${pid}/fd`);
        } catch {
          continue;
        }
        for (const fd of fds) {
          let target = "";
          try {
            target = readlinkSync(`/proc/${pid}/fd/${fd}`);
          } catch {
            continue;
          }
          const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
          const state = inode === undefined ? undefined : stateOf.get(inode);
          if (state === undefined || state === "LISTEN") continue;
          commands.add(comm.get(pid) ?? "?");
          states.set(state, (states.get(state) ?? 0) + 1);
        }
      }
      return { states, commands };
    };
    /** The same from lsof, where there's no /proc (macOS). */
    const lsofSockets = (): {
      states: Map<string, number>;
      commands: Set<string>;
    } => {
      // Every process once, with its parent (-R): the chain runs through processes without sockets.
      const parent = new Map<string, string>();
      for (const f of lsof(["-R", "-d", "cwd"])) parent.set(f[1]!, f[2]!);
      const states = new Map<string, number>();
      const commands = new Set<string>();
      for (const f of lsof(["-iTCP"])) {
        if (!under(parent, f[1]!)) continue;
        const state = /\((\w+)\)$/.exec(f.join(" "))?.[1] ?? "?";
        if (state === "LISTEN") continue;
        commands.add(f[0]!);
        states.set(state, (states.get(state) ?? 0) + 1);
      }
      return { states, commands };
    };
    /** The serve's processes' TCP sockets by state: processes whose parent chain reaches the serve. */
    const sockets = existsSync("/proc/net/tcp") ? procSockets : lsofSockets;
    const total = (s: Map<string, number>) =>
      [...s.values()].reduce((a, b) => a + b, 0);
    const show = (s: Map<string, number>) =>
      JSON.stringify(Object.fromEntries(s));
    // The requests take turns over several agents, so no one credential passes its burst limit (a
    // 10-second bucket of its own, packages/lib/src/shed.ts).
    const agents: Agent[] = [];
    for (let i = 0; i < 16; i++)
      agents.push(
        await admin<Agent>("POST", "/acceptance/agents", {
          name: `flat-${process.pid}-${i}`,
        }),
      );
    let turn = 0;
    const CONCURRENCY = 32;
    const pool = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
    // GET /api/v3/user: the agent's Account DO answers it.
    const one = () =>
      new Promise<void>((resolve, reject) => {
        http
          .get(
            {
              host: "127.0.0.1",
              port: PORT,
              path: "/api/v3/user",
              headers: {
                authorization: `Bearer ${agents[turn++ % agents.length]!.token}`,
              },
              agent: pool,
            },
            (r) => {
              r.resume();
              r.on("end", () =>
                r.statusCode === 200
                  ? resolve()
                  : reject(new Error(`/api/v3/user → ${r.statusCode}`)),
              );
            },
          )
          .on("error", reject);
      });
    const drive = async (n: number) => {
      let left = n;
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          while (left-- > 0) await one();
        }),
      );
    };
    const heard = () =>
      existsSync(loopbackTrace)
        ? readFileSync(loopbackTrace, "utf8")
            .split("\n")
            .filter((l) => l !== "")
        : [];
    const N = 500;
    await drive(CONCURRENCY * 2);
    const before = sockets();
    const heardBefore = heard().length;
    await drive(N);
    const afterN = sockets();
    await drive(2 * N);
    const after3N = sockets();
    const during = heard().slice(heardBefore);
    pool.destroy();
    expect(
      before.commands.has("workerd"),
      `no workerd among the serve's processes' sockets (${[...before.commands].join(", ")}): the check would see nothing`,
    );
    // Each client socket has workerd's end and the hops behind it; anything beyond that grew. A
    // snapshot varies by a few dozen between samples (keep-alive sockets idling out, a loaded
    // machine), so growth is measured against the higher steady-state sample: a leak adds with every
    // request, and 2N more would show it as hundreds.
    const slack = 2 * CONCURRENCY;
    const [b, n, n3] = [before, afterN, after3N].map((s) => total(s.states));
    expect(
      n3! <= Math.max(b!, n!) + slack,
      `the serve's sockets grew with requests: ${show(before.states)} before, ${show(afterN.states)} after ${N}, ${show(after3N.states)} after ${3 * N}`,
    );
    const waiting = (s: Map<string, number>) => s.get("CLOSE_WAIT") ?? 0;
    expect(
      waiting(after3N.states) <= waiting(before.states) + CONCURRENCY / 2,
      `CLOSE_WAIT piles up: ${waiting(before.states)} before, ${waiting(after3N.states)} after ${3 * N}`,
    );
    // The handful a serve sends on its own (a reload, a log line) is fine; one per request isn't.
    const kinds = new Map<string, number>();
    for (const l of during) {
      const k = l.split(" ").slice(1).join(" ");
      kinds.set(k, (kinds.get(k) ?? 0) + 1);
    }
    expect(
      during.length < N / 10,
      `Miniflare's loopback server heard ${during.length} requests over ${3 * N} (${show(kinds)}): does scripts/workers.ts still leave out the inspector, the outbound service and request logging?`,
    );
  },
);

// 6. No file watchers: a serve watches nothing, not even a dev registry folder. Each watcher is a handle, and many serves at once on one machine ran out of
// them (EMFILE). By now the serve has started, served and seen its watched files change.
await check("no file watchers: no process of the serve opened one", () => {
  const opened = existsSync(watchTrace)
    ? readFileSync(watchTrace, "utf8").trim()
    : "";
  expect(opened === "", `serve opened file watchers:\n${opened}`);
});

stop();

// 5. A stale engine: GITHOST_PREBUILT with an engine that reports another source hash. serve must
// exit before starting it (no "ready"), saying why.
await check(
  "an engine built from other sources is refused: serve exits and says to rebuild",
  async () => {
    const pre = join(tmp, "prebuilt");
    mkdirSync(pre);
    const fake = join(pre, "githost-engine");
    writeFileSync(fake, "#!/bin/sh\necho src-000000000000000000000000\n");
    chmodSync(fake, 0o755);
    // The rest is there, as scripts/prebuild.ts lays it out, so only the engine is wrong.
    symlinkSync(fake, join(pre, "githost-job-runner"));
    symlinkSync(join(root, "apps"), join(pre, "apps"));
    const c = spawn(process.execPath, [join(root, "scripts/serve-system.ts")], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(PORT),
        ACCEPTANCE_TOKEN: TOKEN,
        GITHOST_PREBUILT: pre,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    serverPid = c.pid;
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    const code = await new Promise<number | string | null>((resolve) => {
      const t = setTimeout(() => resolve("timeout"), 60_000);
      c.on("exit", (code) => (clearTimeout(t), resolve(code)));
    });
    serverPid = undefined;
    if (code === "timeout")
      try {
        process.kill(-c.pid!, "SIGTERM");
      } catch {}
    expect(
      code !== 0 && code !== "timeout",
      `serve exit: ${code}\n${out.slice(-2000)}`,
    );
    expect(
      !/githost ready on/.test(out),
      `serve printed ready:\n${out.slice(-2000)}`,
    );
    expect(
      /githost-engine built from other sources \(.* is src-0{24}, this checkout is src-[0-9a-f]{24}\): rebuild \(pnpm build\)/.test(
        out,
      ),
      `no rebuild message:\n${out.slice(-2000)}`,
    );
  },
);

console.log(failed > 0 ? `${failed} failed` : "all passed");
process.exit(failed > 0 ? 1 : 0);
