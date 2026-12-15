#!/usr/bin/env node
// Fetches with unmodified git clients, compared with git's own server on the same history:
// - partial-clone filters (blob:none, blob:limit, tree:<depth>, object:type, combine) and
//   --shallow-exclude (deepen-not), in protocol v0 and v2: the same objects, the same shallow
//   boundary, and git's own refusals (sparse:oid, a deepen-not that names no ref);
// - incremental fetches streamed by the Worker (apps/gateway/src/fetch/plan.ts): a push-then-fetch
//   loop never reaches the engine (every upload-pack answer says x-githost-path: stream), with a
//   client that has commits of its own, and with transfer.fsckObjects on; fetches across a pack
//   that isn't a cut go to the engine.
//   node tests/api/fetch.ts --serve     (its own host on a free port)
//   PORT=<port> ACCEPTANCE_TOKEN=<t> node tests/api/fetch.ts    (a host already running)
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import type { Principal, ShResult } from "./types.ts";
import { servePort } from "../port.ts";

const env = (k: string): string | undefined =>
  process.env[k] === "" ? undefined : process.env[k];
const PORT = process.argv.includes("--serve")
  ? await servePort()
  : Number(env("PORT") ?? 8792);
const TOKEN = env("ACCEPTANCE_TOKEN") ?? "api-test-token";
const BASE = `http://127.0.0.1:${PORT}`;
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(
  join(env("GITHOST_TEST_TMP") ?? tmpdir(), "githost-fetch-"),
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
let tick = 0;
const sh = (
  cmd: string,
  args: string[],
  cwd?: string,
  extra: Record<string, string> = {},
) =>
  new Promise<ShResult>((resolve) => {
    // Distinct, increasing commit times, so every history is the same on every run.
    const date = `${1_800_000_000 + tick++ * 60} +0000`;
    execFile(
      cmd,
      args,
      {
        cwd,
        maxBuffer: 1 << 26,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@x",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@x",
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
          ...extra,
        },
      },
      (err, stdout, stderr) =>
        resolve({
          code: err !== null ? ((err.code as number | undefined) ?? 1) : 0,
          stdout,
          stderr,
        }),
    );
  });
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

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn("pnpm", ["acceptance:serve"], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), ACCEPTANCE_TOKEN: TOKEN },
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
  });
  return child;
}

/** Every object in a clone, `<oid> <type>`, sorted. */
async function objects(dir: string): Promise<string[]> {
  const out = await git(
    dir,
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectname) %(objecttype)",
  );
  return out.split("\n").filter((l) => l !== "");
}
function shallowOf(dir: string): string {
  try {
    return readFileSync(join(dir, ".git", "shallow"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .sort()
      .join(",");
  } catch {
    return "";
  }
}
/** Each upload-pack answer's x-githost-path, in order, from GIT_TRACE_CURL's stderr. */
function paths(stderr: string): string[] {
  return [...stderr.matchAll(/x-githost-path: (\w[\w-]*)/gi)].map((m) => m[1]!);
}
const TRACE = { GIT_TRACE_CURL: "1", GIT_TRACE_CURL_NO_DATA: "1" };

/** A history with depth: nested directories, a side branch, annotated and light tags. */
async function fixture(dir: string) {
  await git(tmp, "init", "-q", "-b", "main", dir);
  const put = (p: string, s: string) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), s);
  };
  for (let i = 1; i <= 4; i++) {
    put("top.txt", `top ${i}\n`);
    put("a/x.txt", `a ${i}\n`);
    put("a/b/y.txt", `b ${i}\n`);
    put("a/b/c/z.txt", `c ${i}\n`.repeat(i * 50));
    put("d/same.txt", "same\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-qm", `c${i}`);
    if (i === 2) await git(dir, "tag", "-a", "v1", "-m", "v1");
    if (i === 3) await git(dir, "tag", "light");
  }
  await git(dir, "tag", "-a", "v2", "-m", "v2");
  await git(dir, "checkout", "-qb", "side", "HEAD~2");
  put("side.txt", "side\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-qm", "side");
  await git(dir, "checkout", "-q", "main");
}

async function main() {
  const server = process.argv.includes("--serve") ? await serve() : null;
  const R = `f${Date.now().toString(36)}`;
  const alice = await ok<Principal>("POST", "/api/principals", {
    name: `alice-${R}`,
    kind: "agent",
  });
  const mkRepo = async (name: string) => {
    await ok("POST", "/api/repos", {
      name,
      writers: [alice.name],
      readers: [],
    });
    return `http://${alice.name}:${encodeURIComponent(alice.token)}@127.0.0.1:${PORT}/${name}.git`;
  };
  try {
    // ---- filters and deepen-not, against git's own server ----
    const src = join(tmp, "src");
    await fixture(src);
    const url = await mkRepo(`filters-${R}`);
    await git(src, "push", "-q", url, "--all");
    await git(src, "push", "-q", url, "--tags");
    // git's own upload-pack over file://, filters allowed, for the reference answer.
    await git(src, "config", "uploadpack.allowFilter", "true");
    const ref = `file://${src}`;

    const same = async (
      what: string,
      v: string,
      args: string[],
    ): Promise<void> => {
      const n = `${what.replace(/[^a-z0-9]/gi, "_")}-v${v}`;
      const a = join(tmp, `ours-${n}`);
      const b = join(tmp, `git-${n}`);
      const ra = await sh(
        "git",
        [
          "-c",
          `protocol.version=${v}`,
          "clone",
          "-q",
          "--no-checkout",
          ...args,
          url,
          a,
        ],
        tmp,
      );
      const rb = await sh(
        "git",
        [
          "-c",
          `protocol.version=${v}`,
          "clone",
          "-q",
          "--no-checkout",
          ...args,
          ref,
          b,
        ],
        tmp,
      );
      expect(rb.code === 0, `git's own server: ${rb.stderr}`);
      expect(ra.code === 0, `githost: ${ra.stderr.slice(-400)}`);
      const [oa, ob] = [await objects(a), await objects(b)];
      expect(
        oa.join() === ob.join(),
        `objects differ: githost ${oa.length}, git ${ob.length}: only githost ${oa.filter((o) => !ob.includes(o)).join(" ")}; only git ${ob.filter((o) => !oa.includes(o)).join(" ")}`,
      );
      expect(
        shallowOf(a) === shallowOf(b),
        `shallow: githost [${shallowOf(a)}], git [${shallowOf(b)}]`,
      );
    };
    const specs: [string, string[]][] = [
      ["blob:none", ["--filter=blob:none"]],
      ["blob:limit=100", ["--filter=blob:limit=100"]],
      ["tree:0", ["--filter=tree:0"]],
      ["tree:1", ["--filter=tree:1"]],
      ["tree:2", ["--filter=tree:2"]],
      ["tree:3", ["--filter=tree:3"]],
      ["tree:9", ["--filter=tree:9"]],
      ["object:type=commit", ["--filter=object:type=commit"]],
      ["object:type=tag", ["--filter=object:type=tag"]],
      ["object:type=tree", ["--filter=object:type=tree"]],
      ["object:type=blob", ["--filter=object:type=blob"]],
      [
        "combine:tree:3+blob:limit=100",
        ["--filter=tree:3", "--filter=blob:limit=100"],
      ],
      [
        "combine:object:type=blob+blob:limit=10",
        ["--filter=object:type=blob", "--filter=blob:limit=10"],
      ],
      ["--shallow-exclude=v1", ["--shallow-exclude=v1"]],
      [
        "--shallow-exclude=v1 --shallow-exclude=light",
        ["--shallow-exclude=v1", "--shallow-exclude=light"],
      ],
      [
        "--shallow-exclude=refs/tags/v1 --branch side",
        ["--shallow-exclude=refs/tags/v1", "--branch", "side"],
      ],
      [
        "--shallow-exclude=v1 --filter=tree:1",
        ["--shallow-exclude=v1", "--filter=tree:1"],
      ],
    ];
    for (const v of ["0", "2"])
      for (const [what, args] of specs)
        await check(
          `v${v} clone ${what}: the same objects and shallow boundary as git's own server`,
          () => same(what, v, args),
        );

    for (const v of ["0", "2"]) {
      await check(
        `v${v} fetch --shallow-exclude deepens a shallow clone as git's own server does`,
        async () => {
          const out: string[][] = [];
          for (const [i, u] of [url, ref].entries()) {
            const d = join(tmp, `deepen-${v}-${i}`);
            await git(
              tmp,
              "-c",
              `protocol.version=${v}`,
              "clone",
              "-q",
              "--no-checkout",
              "--depth=1",
              u,
              d,
            );
            await git(
              d,
              "-c",
              `protocol.version=${v}`,
              "fetch",
              "-q",
              "--shallow-exclude=v1",
              "origin",
            );
            out.push([shallowOf(d), ...(await objects(d))]);
          }
          expect(
            out[0]!.join() === out[1]!.join(),
            `githost ${out[0]!.join(" ")}\ngit ${out[1]!.join(" ")}`,
          );
        },
      );
      await check(
        `v${v} refusals read as git's own: sparse:oid, a deepen-not that is no ref, depth with deepen-not`,
        async () => {
          const cases: [string[], string][] = [
            [
              ["--filter=sparse:oid=main:top.txt"],
              "filter 'sparse:oid' not supported",
            ],
            [
              ["--shallow-exclude=nosuch"],
              "deepen-not is not a ref: deepen-not nosuch",
            ],
            [
              ["--depth=1", "--shallow-exclude=v1"],
              "deepen and deepen-since (or deepen-not) cannot be used together",
            ],
          ];
          for (const [args, msg] of cases) {
            const r = await sh(
              "git",
              [
                "-c",
                `protocol.version=${v}`,
                "clone",
                "-q",
                "--no-checkout",
                ...args,
                url,
                join(tmp, `refuse-${v}-${args.length}-${Date.now()}`),
              ],
              tmp,
            );
            expect(
              r.code !== 0 &&
                r.stderr.includes(`remote error: `) &&
                r.stderr.includes(msg),
              `${args.join(" ")}: ${r.stderr}`,
            );
          }
        },
      );
    }
    await check(
      "a partial clone fetches what it lacks later, on demand (tree:1, then checkout)",
      async () => {
        const d = join(tmp, "lazy");
        await git(tmp, "clone", "-q", "--filter=tree:1", url, d);
        expect(
          (await git(d, "show", "HEAD:a/b/c/z.txt")).startsWith("c 4"),
          "lazily fetched blob",
        );
        const f = await sh("git", ["fsck", "--connectivity-only"], d);
        expect(f.code === 0, `fsck: ${f.stderr}`);
      },
    );

    // ---- incremental fetches in the Worker ----
    for (const v of ["0", "2"]) {
      const inc = await mkRepo(`inc${v}-${R}`);
      const work = join(tmp, `work${v}`);
      await git(tmp, "init", "-q", "-b", "main", work);
      const commit = async (file: string, text: string) => {
        mkdirSync(dirname(join(work, file)), { recursive: true });
        writeFileSync(join(work, file), text);
        await git(work, "add", "-A");
        await git(work, "commit", "-qm", `${file}: ${text.slice(0, 20)}`);
      };
      await commit("src/lib/a.txt", "a\n");
      await commit("README", "readme\n");
      await git(work, "push", "-q", inc, "main");
      const client = join(tmp, `client${v}`);
      await git(tmp, "clone", "-q", inc, client);
      // A strict client: index-pack checks every link of what it receives.
      await git(client, "config", "transfer.fsckObjects", "true");
      await git(client, "config", "protocol.version", v);
      const fetchStreams = async (what: string, want: string) => {
        const r = await sh("git", ["fetch", "-q", "origin"], client, TRACE);
        expect(r.code === 0, `${what}: fetch: ${r.stderr.slice(-600)}`);
        const p = paths(r.stderr).filter((x) => x !== "ls-refs");
        expect(
          p.length > 0 && p.every((x) => x === "stream"),
          `${what}: upload-pack answers ${JSON.stringify(p)}, every one should be the Worker's stream`,
        );
        expect(
          (await git(client, "rev-parse", "origin/main")) === want,
          `${what}: origin/main`,
        );
      };
      await check(
        `v${v} push-then-fetch, ten times: every fetch streamed by the Worker, no engine call`,
        async () => {
          for (let i = 0; i < 10; i++) {
            await commit(`src/lib/f${i % 3}.txt`, `round ${i}\n`);
            if (i % 4 === 3) await commit("src/new/dir/g.txt", `nested ${i}\n`);
            await git(work, "push", "-q", inc, "main");
            await fetchStreams(
              `round ${i}`,
              await git(work, "rev-parse", "HEAD"),
            );
          }
          const f = await sh(
            "git",
            ["fsck", "--full", "--strict", "--no-dangling"],
            client,
          );
          expect(f.code === 0, `fsck: ${f.stderr}`);
        },
      );
      await check(
        `v${v} a client two pushes behind, with commits of its own, fetches from the Worker`,
        async () => {
          await commit("src/lib/f1.txt", "behind 1\n");
          await git(work, "push", "-q", inc, "main");
          await commit("src/lib/f2.txt", "behind 2\n");
          await git(work, "push", "-q", inc, "main");
          writeFileSync(join(client, "mine.txt"), "local\n");
          await git(client, "add", "-A");
          await git(client, "commit", "-qm", "local work");
          await fetchStreams("behind", await git(work, "rev-parse", "HEAD"));
          await git(client, "rebase", "-q", "origin/main");
          expect(
            (await git(client, "show", "HEAD:src/lib/f2.txt")) === "behind 2",
            "rebased onto the fetched history",
          );
          const f = await sh(
            "git",
            ["fsck", "--full", "--strict", "--no-dangling"],
            client,
          );
          expect(f.code === 0, `fsck: ${f.stderr}`);
        },
      );
      await check(
        `v${v} a pack that isn't a cut (a file copied from another branch) goes to the engine, and the fetch is complete`,
        async () => {
          await git(work, "checkout", "-qb", `other${v}`);
          await commit("other.txt", `only on the other branch ${v}\n`);
          await git(work, "push", "-q", inc, `other${v}`);
          await fetchStreams(
            "other branch",
            await git(work, "rev-parse", "main"),
          );
          await git(work, "checkout", "-q", "main");
          // The same blob, at a new path on main: the push leaves it out, and the engine can't
          // prove main's history holds it.
          await commit("copied.txt", `only on the other branch ${v}\n`);
          await git(work, "push", "-q", inc, "main");
          const r = await sh("git", ["fetch", "-q", "origin"], client, TRACE);
          expect(r.code === 0, `fetch: ${r.stderr.slice(-600)}`);
          expect(
            paths(r.stderr).includes("engine"),
            `answers ${JSON.stringify(paths(r.stderr))}: expected the engine`,
          );
          expect(
            (await git(client, "rev-parse", "origin/main")) ===
              (await git(work, "rev-parse", "HEAD")),
            "origin/main",
          );
          // The next push builds on it: the Worker again.
          await commit("after.txt", "after\n");
          await git(work, "push", "-q", inc, "main");
          await fetchStreams(
            "after the engine's fetch",
            await git(work, "rev-parse", "HEAD"),
          );
        },
      );
    }

    // ---- merges of branches the client holds ----
    await check(
      "a client holding every branch fetches their merges without what the branches brought",
      async () => {
        // githost/program's shape: project branches merged into main, main merged back into
        // them. Each branch carries a large file of its own, which a client holding the branch
        // already has: the fetch after the merges must not send it again (the engine counted a
        // merge's objects as the union over its parents, 750-900 MB to agents a few commits
        // behind on every branch).
        const mu = await mkRepo(`merges-${R}`);
        const work = join(tmp, "merges-work");
        await git(tmp, "init", "-q", "-b", "main", work);
        const put = async (file: string, text: string) => {
          mkdirSync(dirname(join(work, file)), { recursive: true });
          writeFileSync(join(work, file), text);
          await git(work, "add", "-A");
          await git(work, "commit", "-qm", file);
        };
        await put("README", "readme\n");
        const branches = ["project/a", "project/b", "project/c"];
        for (const [i, b] of branches.entries()) {
          await git(work, "checkout", "-qb", b, "main");
          // 300 KB that doesn't compress: what a branch's screenshots weigh.
          const big = Array.from({ length: 300_000 / 40 }, (_, n) =>
            createHash("sha1").update(`${b} ${i} ${n}`).digest("hex"),
          ).join("");
          await put(`${b}/big.bin`, big);
        }
        // A branch never merged, with a small file main later copies: main's pack then isn't a
        // cut, so the Worker can't stream the fetch and the engine counts it (as githost/program's
        // fetches went).
        await git(work, "checkout", "-qb", "project/d", "main");
        await put("project/d/small.txt", "only on project/d\n");
        await git(work, "checkout", "-q", "main");
        await git(work, "push", "-q", mu, "--all");
        const client = join(tmp, "merges-client");
        await git(tmp, "clone", "-q", "--no-checkout", mu, client);
        await git(client, "config", "transfer.fsckObjects", "true");
        for (const b of branches) {
          await git(work, "merge", "-q", "--no-ff", "-m", `merge ${b}`, b);
          await git(work, "checkout", "-q", b);
          await put(`${b}/notes.md`, `after the merge: ${b}\n`);
          await git(work, "merge", "-q", "--no-ff", "-m", "merge main", "main");
          await git(work, "checkout", "-q", "main");
        }
        await put("copied.txt", "only on project/d\n");
        await git(work, "push", "-q", mu, "--all");
        const loose = async () => {
          const v = await git(client, "count-objects", "-v");
          const n = (k: string) =>
            Number(new RegExp(`^${k}: (\\d+)$`, "m").exec(v)?.[1] ?? "0");
          return {
            count: n("count") + n("in-pack"),
            kib: n("size") + n("size-pack"),
          };
        };
        const before = await loose();
        const r = await sh(
          "git",
          ["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"],
          client,
          TRACE,
        );
        expect(r.code === 0, `fetch: ${r.stderr.slice(-600)}`);
        const after = await loose();
        const sent = {
          count: after.count - before.count,
          kib: after.kib - before.kib,
        };
        const via = paths(r.stderr).filter((x) => x !== "ls-refs");
        console.log(
          `INFO merges fetch: ${sent.count} objects, ${sent.kib} KiB, via ${JSON.stringify(via)}`,
        );
        // Six merges and three small commits: their commits and trees and three small files.
        // Any branch's large file sent again would be 300 KB on its own.
        expect(
          via.includes("engine"),
          `answers ${JSON.stringify(via)}: expected the engine`,
        );
        expect(
          sent.kib < 100,
          `the fetch sent ${sent.count} objects, ${sent.kib} KiB, via ${JSON.stringify(via)}`,
        );
        for (const b of ["main", ...branches])
          expect(
            (await git(client, "rev-parse", `origin/${b}`)) ===
              (await git(work, "rev-parse", b)),
            `origin/${b}`,
          );
        // Sending less is right only if nothing it holds is missing.
        const f = await sh("git", ["fsck", "--connectivity-only"], client);
        expect(f.code === 0, `fsck: ${f.stderr}`);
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
    else console.log(`kept ${tmp}`);
  }
  process.exit(failures > 0 ? 1 : 0);
}
await main();
