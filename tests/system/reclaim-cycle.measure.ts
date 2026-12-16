// A measurement that asserts nothing, kept out of test:system's *.test.ts on purpose (githost#28):
// how long each reclaim step takes on the whole system with the real engine, while a branch moves
// every MOVE_MS (default 20 s) for at most FOR_MS (default 300 s). Each change of the administrator's
// reclaim state, and each engine or reclaim line the server logs, is printed with its time.
//
//   MOVE_MS=20000 node --test tests/system/reclaim-cycle.measure.ts
//
// On 2026-12-16 (plat-md, a 1-vCPU githost.ai container) a whole step took about 1 s (copy roots,
// putRoots, startJob, the engine, its report, the queue, the swap), of which the engine's rewrite was
// 9 ms: so where production's steps take minutes, it's the engine's call (a cold Container, the fill,
// another job running), not the Repo DO's plumbing.
import { ok } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const OWNER = "ada";
const REPO = OWNER + "/open";
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-cycle-"));
const run = promisify(execFile);

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("reclaim's collect-again cycle, measured", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada = "";
  const t0 = Date.now();
  const at = (): string => ((Date.now() - t0) / 1000).toFixed(1);

  async function did(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: "Bearer " + ada,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
    return text === "" ? null : JSON.parse(text);
  }

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: tmp,
        GIT_AUTHOR_NAME: "s",
        GIT_AUTHOR_EMAIL: "s@example.invalid",
        GIT_COMMITTER_NAME: "s",
        GIT_COMMITTER_EMAIL: "s@example.invalid",
      },
      timeout: 120_000,
    });
    return stdout.trim();
  }

  const echo = (l: string): void => {
    if (/rewrite|reclaim|collect|swap|scan/i.test(l))
      console.log(`# ${at()} s serve: ${l.slice(0, 300)}`);
  };

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...provider.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    createInterface({ input: child.stderr }).on("line", echo);
    const up = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        echo(l);
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready");
    ada = (await claimFirstAdminSession(base, CODE, OWNER)).token;
    await did("POST", "/api/v3/user/repos", { name: "open", private: false });
  });

  after(async () => {
    const child = serve;
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("logs each reclaim state while a branch moves", async () => {
    const work = mkdtempSync(join(tmp, "work-"));
    await git(work, "init", "-q", "-b", "main");
    await git(
      work,
      "remote",
      "add",
      "origin",
      base.replace("://", `://x:${ada}@`) + `/${REPO}.git`,
    );
    let n = 0;
    const commit = async (): Promise<string> => {
      writeFileSync(
        join(work, `f${String(++n)}.txt`),
        randomBytes(4000).toString("hex"),
      );
      await git(work, "add", "-A");
      await git(work, "commit", "-q", "-m", "c" + String(n));
      return git(work, "rev-parse", "HEAD");
    };
    const first = await commit();
    await git(work, "push", "-q", "origin", "main");
    for (let i = 0; i < 3; i++) {
      await commit();
      await git(work, "push", "-q", "origin", "main");
    }
    await git(work, "reset", "-q", "--hard", first);
    await commit();
    await git(work, "push", "-q", "-f", "origin", "main");

    const state = `/api/admin/repos/${encodeURIComponent(REPO)}/reclaim`;
    const moveMs = Number(process.env.MOVE_MS ?? "20000");
    const moving = { stop: false };
    const mover = (async () => {
      let b = 0;
      while (!moving.stop) {
        await new Promise((r) => setTimeout(r, moveMs));
        await commit();
        await git(
          work,
          "push",
          "-q",
          "-f",
          "origin",
          `HEAD:refs/heads/move-${String(b++ % 3)}`,
        );
        console.log(`# ${at()} s: moved a branch`);
      }
    })();
    await did("POST", state);
    let last = "";
    let settled = false;
    const start = Date.now();
    while (Date.now() - start < Number(process.env.FOR_MS ?? "300000")) {
      const s = await did("GET", state);
      const now = JSON.stringify({
        job: field(s, "job"),
        collect: field(s, "collect"),
        scanned_at: field(s, "scanned_at"),
        error: field(s, "error"),
        why: field(s, "why"),
      });
      if (now !== last) {
        console.log(`# ${at()} s: ${now}`);
        last = now;
      }
      if (
        field(s, "job") === null &&
        field(s, "collect") === null &&
        Date.now() - start > 30_000
      ) {
        settled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    moving.stop = true;
    await mover;
    console.log(`# settled: ${String(settled)} at ${at()} s`);
  });
});
