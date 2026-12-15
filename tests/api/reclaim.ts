#!/usr/bin/env node
// The frozen-pack rewrite (ARCHITECTURE.md "Frozen-pack rewrite", engine reclaim.rs): an object
// a deleted branch or a force-push left unreachable leaves storage, R2 included. A secret pushed
// and then pushed away is the case that matters: until the rewrite, a streamed clone (the Worker
// concatenating stored packs whole) handed it to anyone who could read the repository.
//
// Serves its own host with a 200 KB merge cap (GITHOST_REPACK_MAX_BYTES, so packs over 100 KB are
// frozen) and the demo clock (GITHOST_DEV_CLOCK=1): the pushes away and the rewrite run with the
// clock 20 minutes behind, so on the real clock the old pack is past its 15-minute grace and
// collection deletes it from R2 (as forks-gc.ts does). run.ts runs this as a child on a free port.
//   node tests/api/reclaim.ts --serve
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { servePort } from "../port.ts";
import type { ChildProcess } from "node:child_process";
import type { ShResult } from "./types.ts";

/** GET /api/v3/repos/:repo/forks/network: the live packs, the garbage and the ledger. */
interface Network {
  key: string;
  packs: string[];
  garbage: string[];
  holders: Record<string, string[]>;
}
interface Account {
  name: string;
  token: string;
}
interface OkOpts {
  auth?: string;
  body?: unknown;
}

// An empty variable counts as unset.
const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(env("PORT") ?? 8793);
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
const CAP = 200_000;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-reclaim-"),
);
let failures = 0;

const expect: (c: boolean, msg: string) => asserts c = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq = (a: unknown, b: unknown, what: string): void =>
  expect(
    JSON.stringify(a) === JSON.stringify(b),
    `${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );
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
  extra: Record<string, string> = {},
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
          ...extra,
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
  { auth = `Bearer ${TOKEN}`, body }: OkOpts = {},
): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      authorization: auth,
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
  const child = spawn("pnpm", ["acceptance:serve"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_DEV_CLOCK: "1",
      GITHOST_REPACK_MAX_BYTES: String(CAP),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  const stop = () => {
    if (child.pid !== undefined && child.exitCode === null)
      process.kill(-child.pid, "SIGTERM");
  };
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
    stop();
    throw e;
  });
  return child;
}

async function main() {
  const server = process.argv.includes("--serve") ? await serve() : null;
  const R = `rc${Date.now().toString(36)}`;
  const alice = await ok<Account>("POST", "/api/principals", {
    body: { name: `alice-${R}`, kind: "agent" },
  });
  const rita = await ok<Account>("POST", "/api/principals", {
    body: { name: `rita-${R}`, kind: "agent" },
  });
  const bob = await ok<Account>("POST", "/api/principals", {
    body: { name: `bob-${R}`, kind: "agent" },
  });
  const remote = (repo: string, a: Account) =>
    `http://${a.name}:${encodeURIComponent(a.token)}@127.0.0.1:${PORT}/${repo}.git`;
  const full = (r: string) => (r.includes("/") ? r : `acceptance/${r}`);
  const net = (r: string) =>
    ok<Network>("GET", `/api/v3/repos/${full(r)}/forks/network`);
  const r2 = async (prefix: string) =>
    (
      await ok<{ keys: string[] }>(
        "GET",
        `/api/dev/r2?prefix=${encodeURIComponent(prefix)}`,
      )
    ).keys;
  const behind = () =>
    ok("PUT", "/api/dev/clock", {
      body: { at: new Date(Date.now() - 20 * 60_000).toISOString() },
    });
  const realClock = () => ok("PUT", "/api/dev/clock", { body: { at: null } });
  /** 20 minutes ahead: garbage stamped on the real clock is past PACK_GRACE_MS (15 minutes). */
  const ahead = () =>
    ok("PUT", "/api/dev/clock", {
      body: { at: new Date(Date.now() + 20 * 60_000).toISOString() },
    });
  /**
   * Push away with the clock 91 days behind, then come back to 20 minutes behind: a kept tip
   * (refs/archive/, ARCHITECTURE.md "Kept tips") is then past the 90-day restore window, so the
   * expiry pass deletes it and the rewrite may take what only it kept.
   */
  const longAgo = () =>
    ok("PUT", "/api/dev/clock", {
      body: { at: new Date(Date.now() - 91 * 86_400_000).toISOString() },
    });
  let n = 0;
  /** A fresh repository with a working copy, `alice` writing and `rita` reading. */
  const repo = async () => {
    const name = `rc-${R}-${++n}`;
    await ok("POST", "/api/repos", {
      body: { name, writers: [alice.name, bob.name], readers: [rita.name] },
    });
    const work = join(tmp, name);
    await git(tmp, "init", "-q", "-b", "main", work);
    return { name, work };
  };
  /** Commit `bytes` random (incompressible) bytes at `path`; → the blob's id. */
  const commitFile = async (work: string, path: string, bytes: number) => {
    writeFileSync(join(work, path), randomBytes(bytes));
    await git(work, "add", path);
    await git(work, "commit", "-qm", path);
    return git(work, "rev-parse", `HEAD:${path}`);
  };
  /** Does a full clone, as `who`, hold `oid`? The clone passes fsck either way. */
  const cloneHolds = async (r: string, who: Account, oid: string) => {
    const d = join(tmp, `clone-${++n}`);
    await git(tmp, "clone", "-q", remote(r, who), d);
    const f = await sh("git", ["fsck", "--strict", "--no-dangling"], d);
    expect(f.code === 0, `fsck ${r}: ${f.stderr}`);
    const has = await sh("git", ["cat-file", "-e", oid], d);
    rmSync(d, { recursive: true, force: true });
    return has.code === 0;
  };
  /** The pack that holds `oid`: the one a push added. */
  const pushedPack = async (r: string, before: string[]) => {
    const after = (await net(r)).packs.filter((k) => !before.includes(k));
    expect(after.length === 1, `one new pack, got ${after.join(",")}`);
    return after[0] ?? "";
  };
  /**
   * Wait for the rewrite to take `pack` out of the live list, then, back on the real clock, for
   * collection: `pack` leaves R2 unless a fork still holds it (`held`).
   */
  const reclaimed = async (r: string, pack: string, held = false) => {
    await until(
      `the rewrite of ${pack}`,
      async () => !(await net(r)).packs.includes(pack),
    );
    await realClock();
    const key = (await net(r)).key;
    await until(
      `${pack} gone from R2`,
      async () =>
        (await net(r)).garbage.length === 0 &&
        (held || !(await r2(`packs/${key}/`)).includes(`packs/${pack}`)),
    );
  };

  try {
    await check(
      "a deleted branch's secret leaves the live packs and R2",
      async () => {
        const { name, work } = await repo();
        await commitFile(work, "readme", 100);
        await git(work, "push", "-q", remote(name, alice), "main");
        const before = (await net(name)).packs;
        await git(work, "checkout", "-qb", "leak");
        const secret = await commitFile(work, "secret.bin", 300_000);
        await git(work, "push", "-q", remote(name, alice), "leak");
        const leak = await pushedPack(name, before);
        // A streamed clone hands out whole stored packs: the secret travels with any clone.
        expect(
          await cloneHolds(name, rita, secret),
          "before: a clone holds the secret",
        );
        await longAgo();
        await git(work, "push", "-q", remote(name, alice), ":leak");
        await behind();
        await reclaimed(name, leak);
        expect(
          !(await cloneHolds(name, rita, secret)),
          "after: no clone holds the secret",
        );
      },
    );

    await check(
      "a force-pushed secret leaves storage; what's reachable in its pack is copied",
      async () => {
        const { name, work } = await repo();
        await commitFile(work, "readme", 100);
        await git(work, "push", "-q", remote(name, alice), "main");
        const before = (await net(name)).packs;
        // One push of two commits: a file that stays, then the secret on top.
        const kept = await commitFile(work, "keep.bin", 120_000);
        const secret = await commitFile(work, "secret.bin", 300_000);
        await git(work, "push", "-q", remote(name, alice), "main");
        const pack = await pushedPack(name, before);
        await longAgo();
        await git(work, "reset", "-q", "--hard", "HEAD~1");
        await git(work, "push", "-qf", remote(name, alice), "main");
        await behind();
        await reclaimed(name, pack);
        const packs = (await net(name)).packs;
        expect(
          packs.length === before.length + 1,
          `the rewritten pack replaces it: ${packs.join(",")}`,
        );
        expect(
          !(await cloneHolds(name, rita, secret)),
          "no clone holds the secret",
        );
        expect(await cloneHolds(name, rita, kept), "a clone holds keep.bin");
        // Fetches after the rewrite still work, and pushes on top of it too.
        await commitFile(work, "more", 100);
        await git(work, "push", "-q", remote(name, alice), "main");
        expect(await cloneHolds(name, rita, kept), "and after another push");
      },
    );

    await check(
      "a parent's rewrite keeps the pack its fork lists, in R2",
      async () => {
        const { name, work } = await repo();
        await commitFile(work, "readme", 100);
        await git(work, "push", "-q", remote(name, alice), "main");
        const before = (await net(name)).packs;
        const big = await commitFile(work, "big.bin", 300_000);
        await git(work, "push", "-q", remote(name, alice), "main");
        const pack = await pushedPack(name, before);
        const forkName = `rcf-${R}`;
        await ok("POST", `/api/v3/repos/${full(name)}/forks`, {
          auth: `Bearer ${rita.token}`,
          body: { name: forkName },
        });
        const fork = `${rita.name}/${forkName}`;
        expect(
          (await net(fork)).packs.includes(pack),
          "the fork lists the parent's pack",
        );
        // The parent pushes it away; the fork still has it on its main.
        await longAgo();
        await git(work, "reset", "-q", "--hard", "HEAD~1");
        await git(work, "push", "-qf", remote(name, alice), "main");
        await behind();
        await reclaimed(name, pack, true);
        expect(
          (await r2(`packs/${pack}`)).includes(`packs/${pack}`),
          "the fork's pack is still in R2",
        );
        expect(
          await cloneHolds(fork, rita, big),
          "the fork clones whole, big.bin included",
        );
        expect(
          !(await cloneHolds(name, rita, big)),
          "the parent's clone no longer holds big.bin",
        );
      },
    );

    await check(
      "a reviewed, commented pull request head pushed away: every read still answers",
      async () => {
        const { name, work } = await repo();
        const v3 = `/api/v3/repos/${full(name)}`;
        writeFileSync(join(work, "a.txt"), "one\ntwo\n");
        await git(work, "add", "a.txt");
        await git(work, "commit", "-qm", "a");
        await git(work, "push", "-q", remote(name, alice), "main");
        const before = (await net(name)).packs;
        await git(work, "checkout", "-qb", "feat");
        writeFileSync(join(work, "a.txt"), "one\nTWO\n");
        const secret = await commitFile(work, "secret.bin", 300_000);
        await git(work, "push", "-q", remote(name, alice), "feat");
        const h1 = await git(work, "rev-parse", "HEAD");
        const pack = await pushedPack(name, before);
        const pr = await ok<{ number: number }>("POST", `${v3}/pulls`, {
          auth: `Bearer ${alice.token}`,
          body: { title: "feat", head: "feat", base: "main" },
        });
        const n = pr.number;
        await ok("POST", `${v3}/pulls/${n}/reviews`, {
          auth: `Bearer ${rita.token}`,
          body: {
            event: "COMMENT",
            body: "notes",
            comments: [{ path: "a.txt", line: 2, side: "RIGHT", body: "why?" }],
          },
        });
        await ok("POST", `${v3}/pulls/${n}/reviews`, {
          auth: `Bearer ${bob.token}`,
          body: { event: "APPROVE" },
        });
        // The head is pushed away: its commit, tree and secret are reachable from nothing now.
        await longAgo();
        await git(work, "reset", "-q", "--hard", "main");
        writeFileSync(join(work, "a.txt"), "one\nthree\n");
        await git(work, "commit", "-qam", "a again");
        await git(work, "push", "-qf", remote(name, alice), "feat");
        await behind();
        await reclaimed(name, pack);
        expect(
          !(await cloneHolds(name, rita, secret)),
          "no clone holds the old head's secret",
        );
        const read = async (path: string) => {
          const res = await fetch(BASE + path, {
            headers: { authorization: `Bearer ${rita.token}` },
          });
          await res.text();
          return res.status;
        };
        for (const path of [
          `${v3}/pulls/${n}`,
          `${v3}/pulls/${n}/reviews`,
          `${v3}/pulls/${n}/comments`,
          `${v3}/pulls/${n}/files`,
          `${v3}/pulls/${n}/commits`,
        ])
          expect((await read(path)) === 200, `${path} answers 200`);
        const reviews = await ok<{ commit_id: string; state: string }[]>(
          "GET",
          `${v3}/pulls/${n}/reviews`,
        );
        expect(
          reviews.length === 2 && reviews.every((r) => r.commit_id === h1),
          `both reviews keep the old head: ${JSON.stringify(reviews)}`,
        );
        const comments = await ok<{ commit_id: string }[]>(
          "GET",
          `${v3}/pulls/${n}/comments`,
        );
        expect(
          comments.length === 1 && comments[0]?.commit_id === h1,
          `the comment stays on the old head: ${JSON.stringify(comments)}`,
        );
        const threads = await ok<{ is_outdated: boolean }[]>(
          "GET",
          `${v3}/pulls/${n}/threads`,
        );
        expect(
          threads.length === 1 && threads[0]?.is_outdated === true,
          `its thread reads outdated: ${JSON.stringify(threads)}`,
        );
        // No retry: the forget step runs before any request reads the swapped list, and the engine
        // never fetches the old pack again, so a pushed-away commit reads as missing at once.
        const gone = await read(`${v3}/commits/${h1}`);
        expect(
          gone === 404 || gone === 422,
          `the old head reads ${gone}, want 404 or 422`,
        );
      },
    );

    await check(
      "a kept tip survives the rewrite that takes an expired one, and restores whole",
      async () => {
        const { name, work } = await repo();
        const v3 = `/api/v3/repos/${full(name)}`;
        await commitFile(work, "readme", 100);
        await git(work, "push", "-q", remote(name, alice), "main");
        const before = (await net(name)).packs;
        // One push, one pack: `old` and `recent`, each with a file only it holds.
        await git(work, "checkout", "-qb", "old");
        const gone = await commitFile(work, "old.bin", 200_000);
        await git(work, "checkout", "-q", "main");
        await git(work, "checkout", "-qb", "recent");
        const kept = await commitFile(work, "recent.bin", 200_000);
        const tip = await git(work, "rev-parse", "HEAD");
        await git(work, "push", "-q", remote(name, alice), "old", "recent");
        const pack = await pushedPack(name, before);
        // `old` deleted past the window; `recent` deleted within it, while nothing has expired yet,
        // so no rewrite can race the deletion.
        await longAgo();
        await git(work, "push", "-q", remote(name, alice), ":old");
        await ok("PUT", "/api/dev/clock", {
          body: { at: new Date(Date.now() - 30 * 86_400_000).toISOString() },
        });
        await git(work, "push", "-q", remote(name, alice), ":recent");
        await behind();
        await reclaimed(name, pack);
        expect(
          !(await cloneHolds(name, rita, gone)),
          "the expired tip's file is gone",
        );
        const archived = await ok<{ name: string; ref: string; sha: string }[]>(
          "GET",
          `${v3}/archived-refs?ref=refs/heads/recent`,
          {
            auth: `Bearer ${alice.token}`,
          },
        );
        expect(
          archived.length === 1 && archived[0]?.sha === tip,
          `recent's tip is kept: ${JSON.stringify(archived)}`,
        );
        const none = await ok<unknown[]>(
          "GET",
          `${v3}/archived-refs?ref=refs/heads/old`,
          { auth: `Bearer ${alice.token}` },
        );
        expect(
          none.length === 0,
          `old's kept tip expired: ${JSON.stringify(none)}`,
        );
        await ok("POST", `${v3}/archived-refs/restore`, {
          auth: `Bearer ${alice.token}`,
          body: { archive: archived[0].name },
        });
        const d = join(tmp, `clone-${++n}`);
        await git(tmp, "clone", "-q", "-b", "recent", remote(name, rita), d);
        const f = await sh("git", ["fsck", "--strict", "--no-dangling"], d);
        expect(f.code === 0, `the restored branch clones whole: ${f.stderr}`);
        eq(await git(d, "rev-parse", "HEAD"), tip, "at its old tip");
        expect(
          (await sh("git", ["cat-file", "-e", kept], d)).code === 0,
          "with the file only it held",
        );
        rmSync(d, { recursive: true, force: true });
      },
    );

    await check(
      "an administrator expires a repository's kept tips now: they go, and so do packs only they reached",
      async () => {
        const { name, work } = await repo();
        const v3 = `/api/v3/repos/${full(name)}`;
        const kept = () =>
          ok<unknown[]>("GET", `${v3}/archived-refs`, {
            auth: `Bearer ${alice.token}`,
          });
        await commitFile(work, "readme", 100);
        await git(work, "push", "-q", remote(name, alice), "main");
        const before = (await net(name)).packs;
        // Two branches, each with a file only it holds, deleted well within the restore window.
        await git(work, "checkout", "-qb", "a");
        const a = await commitFile(work, "a.bin", 200_000);
        await git(work, "checkout", "-q", "main");
        await git(work, "checkout", "-qb", "b");
        await commitFile(work, "b.bin", 200_000);
        await git(work, "push", "-q", remote(name, alice), "a", "b");
        const pack = await pushedPack(name, before);
        await git(work, "push", "-q", remote(name, alice), ":a", ":b");
        eq((await kept()).length, 2, "two kept tips");
        const packsBefore = (await net(name)).packs.length;
        // Not an administrator: refused, nothing expires.
        const refused = await fetch(
          `${BASE}/api/admin/repos/${name}/kept/expire`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${alice.token}`,
              "content-type": "application/json",
            },
            body: "{}",
          },
        );
        eq(refused.status, 403, "a writer can't expire kept tips");
        const r = await ok<{ kept: number }>(
          "POST",
          `/api/admin/repos/${name}/kept/expire`,
          { body: {} },
        );
        eq(r.kept, 2, "the answer counts the kept tips");
        await until("both kept tips expired", async () =>
          (await kept()).length === 0 ? true : null,
        );
        // The expiry's cutoff is the gateway's clock, so it runs on the real one, and the rewrite
        // may follow before any step here could move the clock behind: its garbage is stamped
        // now. Once the rewrite is in, the clock moves past the grace, then back.
        await until(
          `the rewrite of ${pack}`,
          async () => !(await net(name)).packs.includes(pack),
        );
        await ahead();
        try {
          const key = (await net(name)).key;
          await until(
            `${pack} gone from R2`,
            async () =>
              (await net(name)).garbage.length === 0 &&
              !(await r2(`packs/${key}/`)).includes(`packs/${pack}`),
          );
        } finally {
          await realClock();
        }
        const packsAfter = (await net(name)).packs.length;
        expect(
          packsAfter < packsBefore + 1,
          `the pack only they reached is released: ${packsBefore} live before, ${packsAfter} after`,
        );
        expect(
          !(await cloneHolds(name, rita, a)),
          "a clone no longer holds what only a kept tip reached",
        );
        // The measurement: what it stores against what it holds, and why reclaim rests.
        const state = await ok<{
          packs_total: number;
          bytes_total: number;
          live_total: number | null;
          scanned_at: string | null;
          why: string;
        }>("GET", `/api/admin/repos/${name}/reclaim`);
        eq(state.packs_total, packsAfter, "every live pack counted");
        expect(state.scanned_at !== null, "scanned");
        expect(
          state.live_total !== null && state.live_total <= state.bytes_total,
          `live ${String(state.live_total)} of ${state.bytes_total} stored`,
        );
        expect(
          /^(under threshold|nothing scanned|next rewrites|a rewrite)/.test(
            state.why,
          ),
          `why: ${state.why}`,
        );
      },
    );

    await check(
      "a frozen pack pushed with duplicates is rewritten, and full clones stream again",
      async () => {
        const { name, work } = await repo();
        const big = randomBytes(300_000);
        writeFileSync(join(work, "big.bin"), big);
        await git(work, "add", "big.bin");
        await git(work, "commit", "-qm", "big");
        await git(work, "push", "-q", remote(name, alice), "main");
        const before = (await net(name)).packs;
        // Another history that never fetched: its push carries big.bin again, a duplicate.
        const other = join(tmp, `${name}-other`);
        await git(tmp, "init", "-q", "-b", "side", other);
        writeFileSync(join(other, "big.bin"), big);
        await commitFile(other, "own.bin", 150_000);
        await git(other, "add", "big.bin");
        await git(other, "commit", "-qm", "same big");
        await git(other, "push", "-q", remote(name, alice), "side");
        const pack = await pushedPack(name, before);
        /** How a full clone is served: "stream" (stored packs from R2) or the engine. */
        const path = async () => {
          const d = join(tmp, `clone-${++n}`);
          const r = await sh(
            "git",
            ["clone", "-q", remote(name, rita), d],
            tmp,
            {
              GIT_TRACE_CURL: "1",
              GIT_TRACE_CURL_NO_DATA: "1",
            },
          );
          expect(r.code === 0, `clone: ${r.stderr.slice(-500)}`);
          const f = await sh("git", ["fsck", "--strict", "--no-dangling"], d);
          expect(f.code === 0, `fsck: ${f.stderr}`);
          rmSync(d, { recursive: true, force: true });
          return [...r.stderr.matchAll(/x-githost-path: (\w+)/gi)].at(-1)?.[1];
        };
        await until(
          `the rewrite of ${pack}`,
          async () => !(await net(name)).packs.includes(pack),
        );
        eq(await path(), "stream", "a full clone streams");

        // The read-only check (GET /api/admin/repos/{r}/check, engine reclaim.rs `check`): after
        // the rewrite, every object the refs and kept tips reach is held by a listed pack. A job,
        // collected by its id; administrators only.
        interface CheckOut {
          id: string;
          running?: boolean;
          objects?: number;
          missing_total?: number;
          complete?: boolean;
          missing?: unknown[];
        }
        const first = await ok<CheckOut>(
          "GET",
          `/api/admin/repos/${name}/check`,
        );
        const done =
          first.running === true
            ? await until("the check", async () => {
                const v = await ok<CheckOut>(
                  "GET",
                  `/api/admin/repos/${name}/check?id=${first.id}`,
                );
                return v.running === true ? false : v;
              })
            : first;
        eq(
          [done.missing_total, done.complete, done.missing],
          [0, true, []],
          "nothing the refs reach is missing",
        );
        expect((done.objects ?? 0) > 3, `objects walked: ${done.objects}`);
        const refused = await fetch(`${BASE}/api/admin/repos/${name}/check`, {
          headers: { authorization: `Bearer ${rita.token}` },
        });
        eq(refused.status, 403, "a reader isn't an administrator");
      },
    );
  } finally {
    await realClock().catch(() => {});
    if (server !== null) process.kill(-server.pid!, "SIGTERM");
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(failures > 0 ? `${failures} failed` : "all passed");
  process.exit(failures > 0 ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(2);
});
