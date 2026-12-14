#!/usr/bin/env node
// The repack merge cap (LANDING #124): a merge can take unfrozen packs from both sides of a frozen
// one, and its output goes last. A streamed clone (the Worker concatenating ≤ 8 stored packs) then
// carries packs out of push order. Every stored pack is self-contained (receive advertises no-thin;
// repack writes no thin packs), so no delta's base is in another pack and order can't matter; this
// checks it end to end: such a clone, served by the Worker and not the engine, passes fsck --full.
//
// It serves its own host with a 200 KB cap (GITHOST_REPACK_MAX_BYTES), so packs over 100 KB are
// frozen. run.ts runs it as a child on a free port of its own.
//   node tests/api/repack-cap.ts --serve
import { execFile, spawn } from "node:child_process";
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import type { Principal, ShResult } from "./types.ts";
import { servePort } from "../port.ts";
import { serveSlot } from "../../scripts/serve-slots.ts";

// An empty variable counts as unset.
const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(env("PORT") ?? 8792);
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
const CAP = 200_000;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-repack-cap-"),
);
let failures = 0;

const expect: (c: boolean, msg: string) => asserts c = (c, msg) => {
  if (!c) throw new Error(msg);
};
async function check(name: string, fn: () => Promise<void>) {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${(e as Error).message}`);
  }
}
const sh = (
  cmd: string,
  args: string[],
  cwd?: string,
  env: Record<string, string> = {},
) =>
  new Promise<ShResult>((resolve) =>
    execFile(
      cmd,
      args,
      {
        cwd,
        maxBuffer: 1 << 26,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@x",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@x",
          ...env,
        },
      },
      (err, stdout, stderr) =>
        resolve({
          code: err !== null ? ((err.code as number | undefined) ?? 1) : 0,
          stdout,
          stderr,
        }),
    ),
  );
async function git(cwd: string, ...args: string[]) {
  const r = await sh("git", args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
async function ok<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : null,
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return (text !== "" ? JSON.parse(text) : null) as T;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Polls `fn` until it has an answer: false or null is "not yet".
async function until<T>(
  what: string,
  fn: () => Promise<T | false | null>,
  ms = 60_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== false && v !== null) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  await serveSlot();
  const child = spawn("pnpm", ["acceptance:serve"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_REPACK_MAX_BYTES: String(CAP),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 600_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) =>
      reject(new Error(`serve exited ${c}; see ${join(tmp, "serve.log")}`)),
    );
  }).catch((e: unknown) => {
    // A serve that never got ready is stopped here: nothing else holds it.
    if (child.pid !== undefined && child.exitCode === null)
      process.kill(-child.pid, "SIGTERM");
    throw e;
  });
  return child;
}

async function main() {
  const server = process.argv.includes("--serve") ? await serve() : null;
  const R = `rc${Date.now().toString(36)}`;
  const alice = await ok<Principal>("POST", "/api/principals", {
    name: `alice-${R}`,
    kind: "agent",
  });
  const repo = `rcap-${R}`;
  await ok("POST", "/api/repos", {
    name: repo,
    writers: [alice.name],
    readers: [],
  });
  const url = `http://${alice.name}:${encodeURIComponent(alice.token)}@127.0.0.1:${PORT}/${repo}.git`;
  const packs = async () =>
    (
      await ok<{ packs: string[] }>(
        "GET",
        `/api/v3/repos/acceptance/${repo}/forks/network`,
      )
    ).packs;
  const work = join(tmp, "w");
  await git(tmp, "init", "-q", "-b", "main", work);
  const commit = async (msg: string) => {
    await git(work, "add", ".");
    await git(work, "commit", "-qm", msg);
    await git(work, "push", "-q", url, "main");
  };
  // A text file c1 changes: a delta candidate across the frozen pack and the merge.
  const lines = Array.from(
    { length: 200 },
    (_, i) => `line ${i}: the quick brown fox jumps over the lazy dog`,
  );

  try {
    await check(
      "a streamed clone is complete after a merge around a frozen pack (non-suffix merge)",
      async () => {
        writeFileSync(join(work, "base.txt"), lines.join("\n") + "\n");
        await commit("c0: small, unfrozen");
        const [p1] = await packs();
        expect(p1 !== undefined, "c0 made a pack");
        lines[100] = "line 100: changed";
        writeFileSync(join(work, "base.txt"), lines.join("\n") + "\n");
        writeFileSync(join(work, "big.bin"), randomBytes(150_000));
        await commit("c1: over CAP/2, frozen; base.txt changed");
        const p2 = (await packs())[1];
        // Tiny packs: at eight unfrozen (> their share, 7) a merge is due. Geometrically it takes
        // them all, c0's pack included, which sits before the frozen one; the output goes last.
        for (let i = 0; i < 8; i++) {
          writeFileSync(join(work, `t${i}.bin`), randomBytes(1024)); // so c0's pack is under twice their sum
          await commit(`t${i}`);
        }
        let last: string[] = [];
        const after = await until("the repack", async () => {
          last = await packs();
          return last.includes(p1) ? null : last;
        }).catch((e) => {
          throw new Error(
            `${(e as Error).message}; packs ${JSON.stringify(last)} (c0's ${p1}, frozen ${p2})`,
          );
        });
        expect(
          after[0] === p2 && after.length >= 2 && after.length <= 8,
          `the frozen pack stays first, the merge after it, ≤ 8 packs: ${JSON.stringify(after)} (frozen ${p2})`,
        );
        // Clone through the Worker's stream path, and check every object and delta resolved.
        const d = join(tmp, "clone");
        const r = await sh("git", ["clone", "-q", url, d], tmp, {
          GIT_TRACE_CURL: "1",
          GIT_TRACE_CURL_NO_DATA: "1",
        });
        expect(r.code === 0, `clone: ${r.stderr.slice(-500)}`);
        expect(
          /x-githost-path: stream/i.test(r.stderr),
          "the clone was streamed by the Worker (x-githost-path: stream)",
        );
        const f = await sh(
          "git",
          ["fsck", "--full", "--strict", "--no-dangling"],
          d,
        );
        expect(f.code === 0, `fsck: ${f.stderr}`);
        expect(
          (await git(d, "rev-parse", "HEAD")) ===
            (await git(work, "rev-parse", "HEAD")),
          "clone head",
        );
        expect(
          (await git(d, "show", "HEAD:base.txt")).includes("line 100: changed"),
          "base.txt at its latest version",
        );
      },
    );
  } finally {
    if (server !== null) {
      try {
        process.kill(-server.pid!, "SIGTERM");
      } catch {}
      await new Promise<void>((r) =>
        server.exitCode !== null ? r() : server.once("exit", () => r()),
      );
    }
    if (failures === 0) rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(failures > 0 ? 1 : 0);
}
await main();
