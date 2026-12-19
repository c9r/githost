// scripts/bin-cache.ts: one build per source hash however many checkouts ask at once, a miss when
// the sources change, a stale lock taken over, publishing only what verifies, eviction. The build
// is a stand-in that writes a file (cargo isn't what's under test); the concurrent case runs in
// separate processes, as checkouts do.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  binCacheDir,
  cachedBuild,
  evict,
  KEEP,
  KEEP_DEFAULT,
  lookup,
  openCache,
  untrusted,
} from "../../scripts/bin-cache.ts";
import type { CacheOptions } from "../../scripts/bin-cache.ts";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "githost-bin-cache-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const NAMES = ["githost-engine", "githost-job-runner"];
/** The engine's path in a build's paths: missing fails the test. */
function enginePath(paths: Record<string, string>): string {
  const p = paths["githost-engine"];
  assert.ok(p !== undefined, "no githost-engine path");
  return p;
}
let n = 0;
/** A fresh cache dir, and options for it with these source hashes. */
function setup(hashes: Record<string, string>): {
  o: CacheOptions;
  out: string;
} {
  const dir = join(tmp, `c${++n}`);
  const out = join(tmp, `o${n}`);
  mkdirSync(out, { recursive: true });
  return {
    o: {
      dir,
      names: NAMES,
      hash: (name) => {
        const h = hashes[name];
        assert.ok(h !== undefined, `no source hash for ${name}`);
        return h;
      },
      toolchain: "test-host-000000000000",
      log: () => {},
      pollMs: 20,
    },
    out,
  };
}
/** A stand-in build: writes each binary with its hash as content, counting the builds. */
function fakeBuild(
  out: string,
  content: (name: string) => string,
  count: { n: number },
  ms = 0,
): () => Promise<Record<string, string>> {
  return async () => {
    count.n++;
    await new Promise((r) => setTimeout(r, ms));
    const paths: Record<string, string> = {};
    for (const name of NAMES)
      writeFileSync(
        (paths[name] = join(out, `${name}.${count.n}`)),
        content(name),
      );
    return paths;
  };
}

void test("a miss builds and publishes; the same hashes then hit without building", async () => {
  const { o, out } = setup({
    "githost-engine": "src-a",
    "githost-job-runner": "src-r",
  });
  const count = { n: 0 };
  const first = await cachedBuild(
    o,
    fakeBuild(out, (name) => `${name} 1`, count),
  );
  assert.equal(first.built, true);
  const second = await cachedBuild(
    o,
    fakeBuild(out, (name) => `${name} 2`, count),
  );
  assert.equal(second.built, false);
  assert.equal(count.n, 1);
  assert.equal(
    readFileSync(enginePath(second.paths), "utf8"),
    "githost-engine 1",
  );
  assert.deepEqual(second.paths, first.paths);
});

void test("a changed source misses: a new entry beside the old one", async () => {
  const hashes: Record<string, string> = {
    "githost-engine": "src-a",
    "githost-job-runner": "src-r",
  };
  const { o, out } = setup(hashes);
  const count = { n: 0 };
  const a = await cachedBuild(
    o,
    fakeBuild(out, (name) => `${name} ${hashes[name]}`, count),
  );
  hashes["githost-engine"] = "src-b";
  const b = await cachedBuild(
    o,
    fakeBuild(out, (name) => `${name} ${hashes[name]}`, count),
  );
  assert.equal(b.built, true);
  assert.equal(count.n, 2);
  assert.notEqual(a.paths["githost-engine"], b.paths["githost-engine"]);
  assert.equal(
    readFileSync(enginePath(b.paths), "utf8"),
    "githost-engine src-b",
  );
  assert.equal(readdirSync(join(o.dir, "githost-engine")).length, 2);
  // The toolchain is part of the key too.
  const c = await cachedBuild(
    { ...o, toolchain: "other-host-111111111111" },
    fakeBuild(out, (name) => name, count),
  );
  assert.equal(c.built, true);
});

void test("two processes at once: one builds, the other waits and reuses it", async () => {
  const dir = join(tmp, "concurrent");
  const counter = join(tmp, "concurrent-builds");
  writeFileSync(counter, "");
  const child = (i: number): Promise<{ built: boolean; engine: string }> =>
    new Promise((resolve, reject) => {
      const c = spawn(
        process.execPath,
        [join(here, "bin-cache-child.ts"), dir, counter, String(i)],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      let s = "";
      c.stdout.on("data", (d: Buffer) => (s += d));
      c.on("close", (code) =>
        code === 0
          ? resolve(JSON.parse(s) as { built: boolean; engine: string })
          : reject(new Error(`child ${i} exited ${code}`)),
      );
    });
  const [a, b] = await Promise.all([child(1), child(2)]);
  assert.equal(readFileSync(counter, "utf8").length, 1, "one build");
  assert.deepEqual(
    [a.built, b.built].sort((x, y) => Number(x) - Number(y)),
    [false, true],
    "one built, one reused",
  );
  assert.equal(a.engine, b.engine, "the same binary");
  assert.equal(
    existsSync(join(dir, "locks")) && readdirSync(join(dir, "locks")).length,
    0,
    "the lock is released",
  );
});

void test("a build that outlasts STALE_MS keeps its lock by its heartbeat: nobody builds alongside it", async () => {
  const { o, out } = setup({
    "githost-engine": "src-h",
    "githost-job-runner": "src-i",
  });
  // A build ten times longer than a silent lock may last, as a cold engine build is under load.
  const timing = { ...o, staleMs: 200, heartbeatMs: 40 };
  const count = { n: 0 };
  const first = cachedBuild(
    timing,
    fakeBuild(out, (name) => name, count, 2000),
  );
  await new Promise((r) => setTimeout(r, 100));
  const second = await cachedBuild(
    timing,
    fakeBuild(out, (name) => name, count),
  );
  const built = await first;
  assert.equal(count.n, 1, "one build");
  assert.equal(built.built, true);
  assert.equal(
    second.built,
    false,
    "the waiter reused what the builder published",
  );
  assert.deepEqual(second.paths, built.paths);
});

void test("a lookup alone never builds: the paths on a hit, null on a miss", async () => {
  const { o, out } = setup({
    "githost-engine": "src-l",
    "githost-job-runner": "src-m",
  });
  assert.equal(lookup(o), null);
  const count = { n: 0 };
  const r = await cachedBuild(
    o,
    fakeBuild(out, (name) => name, count),
  );
  assert.deepEqual(lookup(o), r.paths);
  assert.equal(count.n, 1);
});

void test("a stale lock (its owner exited) is taken over", async () => {
  const { o, out } = setup({
    "githost-engine": "src-s",
    "githost-job-runner": "src-t",
  });
  const count = { n: 0 };
  // Take the lock as a process that no longer exists would have: build once to learn the lock id, then fake it.
  await cachedBuild(
    o,
    fakeBuild(out, (name) => name, count),
  );
  rmSync(join(o.dir, "githost-engine"), { recursive: true });
  const locks = join(o.dir, "locks");
  const ghost = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => ghost.on("close", r));
  // Every lock id for this key set: there is one; recreate it, owned by the exited process.
  const { createHash } = await import("node:crypto");
  const id = createHash("sha256")
    .update(
      NAMES.map((name) => `${name}:${o.hash(name)}-${o.toolchain}`).join("\n"),
    )
    .digest("hex")
    .slice(0, 24);
  mkdirSync(join(locks, id));
  writeFileSync(
    join(locks, id, "owner"),
    JSON.stringify({
      pid: ghost.pid,
      host: (await import("node:os")).hostname(),
      at: Date.now(),
    }),
  );
  const r = await cachedBuild(
    o,
    fakeBuild(out, (name) => name, count),
  );
  assert.equal(r.built, true);
  assert.equal(count.n, 2);
});

void test("a build that doesn't verify (a stale uplift) is used but not published", async () => {
  const { o, out } = setup({
    "githost-engine": "src-v",
    "githost-job-runner": "src-w",
  });
  const count = { n: 0 };
  const r = await cachedBuild(
    {
      ...o,
      verify: (name) =>
        name === "githost-engine"
          ? "githost-engine built from other sources"
          : null,
    },
    fakeBuild(out, (name) => name, count),
  );
  assert.equal(r.built, true);
  assert.equal(
    existsSync(join(o.dir, "githost-engine")),
    false,
    "nothing published",
  );
});

void test("GITHOST_BIN_CACHE: on by default in the per-user cache, off when it says so or beside flags the source hash doesn't cover", () => {
  const home = "/h";
  assert.deepEqual(binCacheDir({}, "linux", home), {
    dir: "/h/.cache/githost/bin",
    keep: KEEP_DEFAULT,
  });
  assert.equal(
    binCacheDir({}, "darwin", home).dir,
    "/h/Library/Caches/githost/bin",
  );
  assert.equal(
    binCacheDir({ XDG_CACHE_HOME: "/x" }, "darwin", home).dir,
    "/x/githost/bin",
  );
  // A relative XDG_CACHE_HOME is ignored, as the XDG spec says.
  assert.equal(
    binCacheDir({ XDG_CACHE_HOME: "rel" }, "linux", home).dir,
    "/h/.cache/githost/bin",
  );
  for (const off of ["", "off", "OFF", "0", "false"])
    assert.deepEqual(binCacheDir({ GITHOST_BIN_CACHE: off }), {
      dir: undefined,
      keep: 0,
    });
  assert.deepEqual(binCacheDir({ GITHOST_BIN_CACHE: "/c" }), {
    dir: "/c",
    keep: KEEP,
  });
  assert.equal(
    binCacheDir({
      GITHOST_BIN_CACHE: "/c",
      CARGO_BUILD_JOBS: "4",
      CARGO_TARGET_DIR: "/t",
    }).dir,
    "/c",
  );
  for (const flag of [
    "RUSTFLAGS",
    "CARGO_ENCODED_RUSTFLAGS",
    "CARGO_PROFILE_RELEASE_LTO",
    "CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS",
    "CARGO_BUILD_TARGET",
  ]) {
    assert.equal(
      binCacheDir({ GITHOST_BIN_CACHE: "/c", [flag]: "x" }).dir,
      undefined,
      flag,
    );
    assert.equal(binCacheDir({ [flag]: "x" }, "linux", home).dir, undefined);
  }
});

void test("only this user's own directory: made private, and refused when others can write it", () => {
  const made = join(tmp, "own", "githost", "bin");
  assert.deepEqual(openCache(made), { dir: made });
  assert.equal(statSync(made).mode & 0o777, 0o700);
  const open = join(tmp, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  const r = openCache(open);
  assert.ok(
    "why" in r && /writable by group or others/.test(r.why),
    JSON.stringify(r),
  );
  chmodSync(open, 0o775);
  assert.ok("why" in openCache(open));
  const link = join(tmp, "link");
  symlinkSync(made, link);
  assert.match(untrusted(link) ?? "", /symbolic link/);
});

void test("a cached binary others can rewrite is a miss: rebuilt and replaced", async () => {
  const { o, out } = setup({
    "githost-engine": "e1",
    "githost-job-runner": "r1",
  });
  const count = { n: 0 };
  const first = await cachedBuild(
    o,
    fakeBuild(out, (name) => name, count),
  );
  assert.equal(first.built, true);
  const engine = enginePath(first.paths);
  chmodSync(engine, 0o666);
  const again = await cachedBuild(
    o,
    fakeBuild(out, (name) => name, count),
  );
  assert.equal(again.built, true, "rebuilt, not taken from the cache");
  assert.equal(count.n, 2);
  assert.equal(
    statSync(engine).mode & 0o022,
    0,
    "replaced by this user's build",
  );
});

void test("eviction: entries unused for a week go, and all but the newest KEEP", () => {
  const dir = join(tmp, "evict");
  const base = join(dir, "githost-engine");
  const now = Date.now();
  for (let i = 0; i < KEEP + 5; i++) {
    const e = join(base, `src-${i}`);
    mkdirSync(e, { recursive: true });
    const t = new Date(now - i * 60_000);
    utimesSync(e, t, t);
  }
  const old = join(base, "src-old");
  mkdirSync(old);
  const week = new Date(now - 8 * 86_400_000);
  utimesSync(old, week, week);
  evict(dir, ["githost-engine"], now);
  const left = readdirSync(base);
  assert.equal(left.length, KEEP);
  assert.ok(
    left.includes("src-0") &&
      !left.includes(`src-${KEEP}`) &&
      !left.includes("src-old"),
  );
});
