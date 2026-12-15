// One repository stays served while a large push or fetch on it is held open, on `pnpm
// serve:system`. A Durable Object coordinates, it doesn't process: a pack streams through Workers
// and the engine, and the repository's Domains are called only at the start and the end of a
// git request. So nothing on the repository, whether an advertisement, an API read, a small
// fetch or a small push to another branch, may wait for another client's pack to finish.
//
// A proxy holds the large transfer mid-body: it forwards the first HOLD bytes of the push's
// upload (or of the clone's download) and then stops. The small operations run while it is held,
// and each has to finish before it is released. That is ordering, not timing: anything that
// queued behind the held stream would wait until the deadline, however fast the machine. Then
// the held transfer is released, and it has to finish too.
import { ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  connect,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";

const ROOT = join(import.meta.dirname, "../..");
const TOKEN = "t";
/** How much of the large transfer passes before the proxy holds it. */
const HOLD = 2 << 20;
/** The large push: incompressible, so its pack is this size too. */
const LARGE = 4;
const LARGE_FILE = 8 << 20;
/** The pushes held at once, and each one's pack. */
const MANY = 8;
const MANY_FILE = 12 << 20;
/** How long one small operation may take while the large one is held. */
const SMALL_DEADLINE_MS = 90_000;

/** Fails with `what()` after SMALL_DEADLINE_MS; its timer doesn't keep the process. */
function deadline(what: () => string): Promise<never> {
  return new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(what())), SMALL_DEADLINE_MS).unref();
  });
}

const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-conc-"));
let serve: ChildProcess | undefined;
let port = 0;
let base = "";

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;

async function admin(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${base}/acceptance/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  strictEqual(res.status, 201, text);
  return JSON.parse(text);
}

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 26,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmp,
      GIT_AUTHOR_NAME: "system",
      GIT_AUTHOR_EMAIL: "system@example.invalid",
      GIT_COMMITTER_NAME: "system",
      GIT_COMMITTER_EMAIL: "system@example.invalid",
    },
    timeout: 300_000,
  });
  return stdout;
}

/**
 * A TCP proxy to serve that holds one direction of a connection once HOLD bytes have passed that
 * way (`up`: client to server, a push's pack; `down`: server to client, a fetch's), until
 * `release`. `held` resolves when a connection is first held.
 */
interface Holding {
  readonly port: number;
  readonly held: Promise<void>;
  /** Resolves once `n` connections are held at the same time. */
  holding(n: number): Promise<void>;
  /** How many are held now. */
  count(): number;
  release(): void;
  close(): Promise<void>;
}

async function holding(dir: "up" | "down"): Promise<Holding> {
  let released = false;
  const waiting: (() => void)[] = [];
  let onHeld = (): void => {};
  const held = new Promise<void>((resolve) => {
    onHeld = resolve;
  });
  const sockets = new Set<Socket>();
  const counts: [number, () => void][] = [];
  const pass = (from: Socket, to: Socket, holds: boolean): void => {
    let passed = 0;
    from.on("data", (chunk: Buffer) => {
      if (!holds || released || passed + chunk.length <= HOLD) {
        passed += chunk.length;
        to.write(chunk);
        return;
      }
      const now = Math.max(0, HOLD - passed);
      passed += chunk.length;
      if (now > 0) to.write(chunk.subarray(0, now));
      from.pause();
      onHeld();
      waiting.push(() => {
        to.write(chunk.subarray(now));
        from.resume();
      });
      for (const [n, resolve] of counts) if (waiting.length >= n) resolve();
    });
    from.on("end", () => to.end());
    from.on("error", () => to.destroy());
  };
  const server: Server = createServer((client) => {
    const upstream = connect(port, "127.0.0.1");
    sockets.add(client).add(upstream);
    pass(client, upstream, dir === "up");
    pass(upstream, client, dir === "down");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    held,
    holding(n) {
      return new Promise<void>((resolve) => {
        if (waiting.length >= n) resolve();
        else counts.push([n, resolve]);
      });
    },
    count: () => waiting.length,
    release() {
      released = true;
      for (const go of waiting.splice(0)) go();
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

before(async () => {
  port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ACCEPTANCE_TOKEN: TOKEN },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serve = child;
  let tail = "";
  createInterface({ input: child.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-4000);
    if (process.env.SYSTEM_LOG === "1") console.error(l);
  });
  const ready = await new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (process.env.SYSTEM_LOG === "1") console.error(l);
      if (l.includes("ready")) resolve(true);
    });
    child.on("exit", () => resolve(false));
  });
  ok(ready, `serve exited before ready:\n${tail}`);
});

after(async () => {
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  rmSync(tmp, { recursive: true, force: true });
});

void describe("one repository under a held large transfer", () => {
  let writer = { name: "", token: "" };
  let repo = "";
  let owner = "";
  const as = (url: string): string =>
    url.replace("://", `://${writer.name}:${writer.token}@`);
  const via = (proxy: number): string =>
    as(repo).replace(`:${String(port)}/`, `:${String(proxy)}/`);

  /**
   * What must not wait for the held transfer, each one in turn, with its wall time: the
   * advertisement, two API reads, a small clone and a small push to a branch of its own.
   */
  async function smallOps(tag: string): Promise<Record<string, number>> {
    const times: Record<string, number> = {};
    const step = async (
      name: string,
      op: () => Promise<void>,
    ): Promise<void> => {
      const t0 = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        op(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${name} waited behind the held transfer`)),
            SMALL_DEADLINE_MS,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      times[name] = Math.round(performance.now() - t0);
    };
    await step("ls-remote", async () => {
      ok((await git(tmp, "ls-remote", as(repo))).includes("refs/heads/main"));
    });
    const api = async (path: string): Promise<void> => {
      const res = await fetch(`${base}/api/v3/repos/${owner}/c${path}`, {
        headers: { Authorization: `Bearer ${writer.token}` },
      });
      const text = await res.text();
      strictEqual(res.status, 200, text);
    };
    await step("api repo", () => api(""));
    await step("api contents", () => api("/contents/README.md"));
    const small = join(tmp, `small-${tag}`);
    await step("small clone", async () => {
      await git(
        tmp,
        "clone",
        "-q",
        "--single-branch",
        "-b",
        "main",
        as(repo),
        small,
      );
    });
    await step("small push", async () => {
      writeFileSync(join(small, `${tag}.txt`), `${tag}\n`);
      await git(small, "add", ".");
      await git(small, "commit", "-qm", tag);
      await git(small, "push", "-q", "origin", `HEAD:refs/heads/side-${tag}`);
    });
    return times;
  }

  void it("makes the repository and its first commit", async () => {
    const made = await admin("agents", { name: "conc-writer" });
    const token = field(made, "token");
    ok(typeof token === "string");
    writer = { name: "conc-writer", token };
    const url = field(
      await admin("repos", { name: "c", writers: [writer.name] }),
      "url",
    );
    ok(typeof url === "string");
    repo = url;
    owner = new URL(url).pathname.split("/")[1] ?? "";
    const work = join(tmp, "work");
    mkdirSync(work);
    await git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, "README.md"), "# c\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "first");
    await git(work, "push", "-q", as(repo), "HEAD:refs/heads/main");
    const quiet = await smallOps("quiet");
    console.log(`unheld: ${JSON.stringify(quiet)}`);
  });

  void it("serves everything else while a large push is held mid-pack", async () => {
    const work = join(tmp, "work");
    await git(work, "checkout", "-qb", "large");
    mkdirSync(join(work, "large"));
    for (let i = 0; i < LARGE; i++)
      writeFileSync(
        join(work, "large", `${String(i)}.bin`),
        randomBytes(LARGE_FILE),
      );
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "large");
    const proxy = await holding("up");
    let settled = false;
    const push = git(
      work,
      "push",
      "-q",
      via(proxy.port),
      "HEAD:refs/heads/large",
    ).finally(() => {
      settled = true;
    });
    push.catch(() => undefined);
    try {
      await proxy.held;
      const times = await smallOps("push");
      console.log(`under a held push: ${JSON.stringify(times)}`);
      strictEqual(settled, false, "the held push ended before it was released");
      proxy.release();
      await push;
    } finally {
      proxy.release();
      await proxy.close();
    }
    const refs = await git(tmp, "ls-remote", as(repo));
    ok(refs.includes("refs/heads/large"), refs);
    ok(refs.includes("refs/heads/side-push"), refs);
  });

  void it("serves everything else while many pushes are held mid-pack at once", async () => {
    // More pushes than a Worker invocation may have connections waiting for headers (6): each
    // held push's engine call waits for its answer until its pack is in.
    const work = join(tmp, "work");
    const proxy = await holding("up");
    const pushes: Promise<string>[] = [];
    let settled = 0;
    for (let k = 0; k < MANY; k++) {
      await git(work, "checkout", "-qB", `many-${String(k)}`, "main");
      writeFileSync(
        join(work, `many-${String(k)}.bin`),
        randomBytes(MANY_FILE),
      );
      await git(work, "add", ".");
      await git(work, "commit", "-qm", `many ${String(k)}`);
      // By its id: the next turn moves HEAD while this push runs.
      const tip = (await git(work, "rev-parse", "HEAD")).trim();
      const p = git(
        work,
        "push",
        "-q",
        via(proxy.port),
        `${tip}:refs/heads/many-${String(k)}`,
      ).finally(() => {
        settled++;
      });
      p.catch(() => undefined);
      pushes.push(p);
    }
    try {
      // All of them held at once: one that fails, or never gets that far, says so.
      await Promise.race([
        proxy.holding(MANY),
        Promise.all(pushes).then(() => {
          throw new Error("the pushes ended without being held");
        }),
        deadline(
          () =>
            `${String(proxy.count())} of ${String(MANY)} pushes reached the hold`,
        ),
      ]);
      const times = await smallOps("many");
      console.log(
        `under ${String(MANY)} held pushes: ${JSON.stringify(times)}`,
      );
      strictEqual(settled, 0, "a held push ended before it was released");
      proxy.release();
      await Promise.all(pushes);
    } finally {
      proxy.release();
      await proxy.close();
    }
    const refs = await git(tmp, "ls-remote", as(repo));
    for (let k = 0; k < MANY; k++)
      ok(refs.includes(`refs/heads/many-${String(k)}`), refs);
  });

  void it("serves everything else while a large clone is held mid-pack", async () => {
    const proxy = await holding("down");
    const copy = join(tmp, "copy");
    let settled = false;
    const clone = git(
      tmp,
      "clone",
      "-q",
      "--no-checkout",
      via(proxy.port),
      copy,
    ).finally(() => {
      settled = true;
    });
    clone.catch(() => undefined);
    try {
      await proxy.held;
      const times = await smallOps("fetch");
      console.log(`under a held clone: ${JSON.stringify(times)}`);
      strictEqual(
        settled,
        false,
        "the held clone ended before it was released",
      );
      proxy.release();
      await clone;
    } finally {
      proxy.release();
      await proxy.close();
    }
    const large = (await git(copy, "rev-parse", "origin/large")).trim();
    strictEqual(
      large,
      (await git(join(tmp, "work"), "rev-parse", "large")).trim(),
    );
  });
});
