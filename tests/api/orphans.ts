#!/usr/bin/env node
// The orphan sweep (apps/gateway/src/repo.ts orphanPage; program
// projects/platform/issues/orphaned-packs-in-r2.md): a pack that reached R2 but never joined the
// repository's list is deleted, once it's older than anything still on its way. Two paths leave one:
// a push whose engine call fails after its upload (git.ts answers 502), and a merge whose Worker
// fails between the engine's upload and addPack. Both leave the same thing, a key under the
// repository's packs/ prefix that no row names, so each case writes that key directly
// (PUT /api/dev/r2, demo switch on) and then starts the work that marks a pass due.
//
// Serves its own host with GITHOST_ORPHAN_AGE_MS=8000, so "older than a day" is 8 seconds.
//   node tests/api/orphans.ts --serve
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
import { oldGateway } from "../../scripts/old-gateway.ts";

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
const AGE = 8000;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-orphans-"),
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
  const child = spawn(process.execPath, oldGateway(), {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: TOKEN,
      GITHOST_DEV_CLOCK: "1",
      GITHOST_ORPHAN_AGE_MS: String(AGE),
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
  const R = `or${Date.now().toString(36)}`;
  const alice = await ok<Account>("POST", "/api/principals", {
    body: { name: `alice-${R}`, kind: "agent" },
  });
  const rita = await ok<Account>("POST", "/api/principals", {
    body: { name: `rita-${R}`, kind: "agent" },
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
  /** A pack in R2 under the repository's prefix that nothing lists. */
  const orphan = async (key: string) => {
    const res = await fetch(
      `${BASE}/api/dev/r2?key=${encodeURIComponent(`packs/${key}`)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: randomBytes(4096),
      },
    );
    expect(res.status === 201, `PUT orphan: ${res.status} ${await res.text()}`);
  };
  let n = 0;
  const repo = async () => {
    const name = `or-${R}-${++n}`;
    await ok("POST", "/api/repos", {
      body: { name, writers: [alice.name], readers: [rita.name] },
    });
    const work = join(tmp, name);
    await git(tmp, "init", "-q", "-b", "main", work);
    writeFileSync(join(work, "a.txt"), `${name}\n`);
    await git(work, "add", "a.txt");
    await git(work, "commit", "-qm", "a");
    await git(work, "push", "-q", remote(name, alice), "main");
    return { name, work, key: (await net(name)).key };
  };
  const push = async (
    work: string,
    name: string,
    what: string,
    branch = "main",
  ) => {
    writeFileSync(join(work, `${what}.txt`), `${what}\n`);
    await git(work, "add", `${what}.txt`);
    await git(work, "commit", "-qm", what);
    await git(work, "push", "-q", remote(name, alice), branch);
  };
  const clones = async (name: string) => {
    const d = join(tmp, `clone-${++n}`);
    await git(tmp, "clone", "-q", remote(name, rita), d);
    const f = await sh("git", ["fsck", "--strict", "--no-dangling"], d);
    rmSync(d, { recursive: true, force: true });
    expect(f.code === 0, `fsck ${name}: ${f.stderr}`);
  };
  const gone = (key: string) =>
    until(
      `${key} gone from R2`,
      async () => !(await r2(`packs/${key}`)).includes(`packs/${key}`),
      AGE * 4 + 30_000,
    );

  try {
    // A repository's first push marks a pass due 2 × AGE on; later work until then changes nothing.
    await check(
      "a pack a failed push left in R2 is deleted once it's a day old; a younger one and the listed packs stay",
      async () => {
        const t = Date.now();
        const { name, work, key } = await repo();
        // What a push that failed after its upload leaves.
        const old = `${key}/${Date.now()}-orphan-push.pack`;
        await orphan(old);
        await push(work, name, "b");
        const listed = (await net(name)).packs;
        // Half an age before the pass: in flight, as far as anyone can tell.
        await sleep(Math.max(0, t + 1.5 * AGE - Date.now()));
        const young = `${key}/${Date.now()}-orphan-young.pack`;
        await orphan(young);
        await gone(old);
        expect(
          (await r2(`packs/${young}`)).includes(`packs/${young}`),
          "a young unlisted pack stays",
        );
        const after = await net(name);
        expect(
          listed.every((k) => after.packs.includes(k)),
          `the listed packs stay listed: ${JSON.stringify(after.packs)}`,
        );
        for (const k of after.packs)
          expect(
            (await r2(`packs/${k}`)).includes(`packs/${k}`),
            `${k} stays in R2`,
          );
        await clones(name);
      },
    );

    await check(
      "a pack a failed merge left in R2 is deleted: the merge marks the pass",
      async () => {
        const { name, work, key } = await repo();
        await git(work, "checkout", "-qb", "feat");
        await push(work, name, "c", "feat");
        const pr = await ok<{ number: number }>(
          "POST",
          `/api/v3/repos/${full(name)}/pulls`,
          {
            auth: `Bearer ${alice.token}`,
            body: { title: "feat", head: "feat", base: "main" },
          },
        );
        // The pushes' pass runs first (a sentinel orphan shows it has), so only the merge marks the next.
        const sentinel = `${key}/${Date.now()}-sentinel.pack`;
        await orphan(sentinel);
        await gone(sentinel);
        const old = `${key}/${Date.now()}-orphan-merge.pack`;
        await orphan(old);
        await ok(
          "PUT",
          `/api/v3/repos/${full(name)}/pulls/${pr.number}/merge`,
          {
            auth: `Bearer ${alice.token}`,
            body: { merge_method: "merge" },
          },
        );
        await gone(old);
        await clones(name);
      },
    );

    await check(
      "in a fork network, the orphan goes through the ledger, and the fork's packs stay",
      async () => {
        const { name, work, key } = await repo();
        const forkName = `orf-${R}`;
        await ok("POST", `/api/v3/repos/${full(name)}/forks`, {
          auth: `Bearer ${rita.token}`,
          body: { name: forkName },
        });
        const fork = `${rita.name}/${forkName}`;
        const borrowed = (await net(fork)).packs;
        const old = `${key}/${Date.now()}-orphan-net.pack`;
        await orphan(old);
        await push(work, name, "d");
        await gone(old);
        for (const k of borrowed)
          expect(
            (await r2(`packs/${k}`)).includes(`packs/${k}`),
            `the fork's ${k} stays in R2`,
          );
        await clones(fork);
      },
    );
  } finally {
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
