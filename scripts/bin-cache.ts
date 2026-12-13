// A cache of built native binaries (githost-engine, githost-runner) shared between checkouts,
// opt-in: GITHOST_BIN_CACHE=<dir>. Unset, nothing here runs and building is as it always was.
//
// Many checkouts of the same commit (agents, worktrees) otherwise each compile the same engine.
// A binary is cached under the source hash it reports (`--source-hash`, crates/source-hash.rs),
// plus the host triple and the compiler, so a checkout whose sources, target or rustc differ
// never gets it; serve checks the hash again before starting a binary (scripts/build.ts
// staleBinary). Builds with flags the hash doesn't cover (RUSTFLAGS, CARGO_PROFILE_*, …) neither
// use nor publish the cache.
//
// Layout: <dir>/<name>/<key>/<name>, key = <source hash>-<host triple>-<rustc commit, 12 hex>.
// Publishing copies to a temporary name beside it, fsyncs and renames: a reader sees the whole
// binary or none. One builder per set of keys: <dir>/locks/<id> is taken by mkdir (atomic); the
// others wait for what it publishes, and take a lock that is older than STALE_MS or whose owner
// has exited. Each publish evicts entries unused for KEEP_DAYS, and all but the newest KEEP of
// each binary.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

/** Environment that changes what cargo builds without changing the source hash. */
const UNCOVERED =
  /^(RUSTFLAGS|RUSTDOCFLAGS|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_RUSTFLAGS|CARGO_BUILD_TARGET|CARGO_PROFILE_.*|CARGO_TARGET_.*_RUSTFLAGS|CARGO_TARGET_.*_LINKER)$/;
export const STALE_MS = 30 * 60_000;
export const KEEP_DAYS = 7;
export const KEEP = 40;

/** The cache directory, or null: unset, or set beside a flag the source hash doesn't cover. */
export function binCacheDir(env: NodeJS.ProcessEnv = process.env): {
  dir: string | null;
  why?: string;
} {
  const dir = env.GITHOST_BIN_CACHE;
  if (dir === undefined || dir === "") return { dir: null };
  const flag = Object.keys(env).find(
    (k) => UNCOVERED.test(k) && (env[k] ?? "") !== "",
  );
  return flag !== undefined ? { dir: null, why: `${flag} is set` } : { dir };
}

/** `<host triple>-<rustc commit, 12 hex>` for the compiler cargo would run (RUSTC, else rustc). */
export function toolchainId(env: NodeJS.ProcessEnv = process.env): string {
  const v = execFileSync(
    env.RUSTC === undefined || env.RUSTC === "" ? "rustc" : env.RUSTC,
    ["-vV"],
    { encoding: "utf8" },
  );
  const host = /^host: (\S+)$/m.exec(v)?.[1] ?? "unknown-host";
  const commit =
    /^commit-hash: ([0-9a-f]+)$/m.exec(v)?.[1]?.slice(0, 12) ??
    createHash("sha256").update(v).digest("hex").slice(0, 12);
  return `${host}-${commit}`;
}

export interface CacheOptions {
  dir: string;
  names: string[];
  /** The source hash each binary is built from (scripts/build.ts sourceHash). */
  hash: (name: string) => string;
  toolchain: string;
  log: (s: string) => void;
  staleMs?: number;
  /** How long to wait for another builder before building alongside it (without publishing). */
  waitMs?: number;
  pollMs?: number;
  /** Why a built binary must not be published (its --source-hash isn't the key's), or null. */
  verify?: (name: string, path: string) => string | null;
}

/** What cachedBuild did: each binary's path, and whether this call ran the build. */
export interface CacheResult {
  paths: Record<string, string>;
  built: boolean;
}

interface Owner {
  pid: number;
  host: string;
  at: number;
}

const keyOf = (o: CacheOptions, name: string): string =>
  `${o.hash(name)}-${o.toolchain}`;
const entry = (o: CacheOptions, name: string): string =>
  join(o.dir, name, keyOf(o, name));

/** Every binary's cached path, touched (for eviction), or null if any is missing. */
function lookup(o: CacheOptions): Record<string, string> | null {
  const paths: Record<string, string> = {};
  for (const n of o.names) {
    const p = join(entry(o, n), n);
    if (!existsSync(p)) return null;
    paths[n] = p;
  }
  const now = new Date();
  for (const n of o.names) {
    try {
      utimesSync(entry(o, n), now, now);
    } catch {}
  }
  return paths;
}

/** Whether a lock's owner is gone: too old, or its process exited (on this host). */
function stale(lock: string, staleMs: number): boolean {
  let owner: Owner;
  try {
    owner = JSON.parse(readFileSync(join(lock, "owner"), "utf8")) as Owner;
  } catch {
    // Taken a moment ago and not yet written, or written by a crashed taker: judge by the directory's age.
    try {
      return Date.now() - statSync(lock).mtimeMs > staleMs;
    } catch {
      return false;
    }
  }
  if (Date.now() - owner.at > staleMs) return true;
  if (owner.host !== hostname()) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (e) {
    // ESRCH: no such process. EPERM: it exists, or it is outside this sandbox (another agent's,
    // whose exit can't be seen from here): then only the STALE_MS age rule frees the lock.
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Take the lock for this set of keys: true if taken, false if someone else holds it. */
function tryLock(lock: string): boolean {
  try {
    mkdirSync(lock);
  } catch {
    return false;
  }
  writeFileSync(
    join(lock, "owner"),
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      at: Date.now(),
    } satisfies Owner),
  );
  return true;
}

/** Copy a built binary into the cache: temporary name, fsync, rename. */
function publish(o: CacheOptions, name: string, from: string): string {
  const dir = entry(o, name);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  copyFileSync(from, tmp);
  const fd = openSync(tmp, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const to = join(dir, name);
  renameSync(tmp, to);
  return to;
}

/** Remove entries unused for KEEP_DAYS, and all but the newest KEEP of each binary. */
export function evict(dir: string, names: string[], now = Date.now()): void {
  for (const n of names) {
    const base = join(dir, n);
    let entries: { path: string; mtime: number }[];
    try {
      entries = readdirSync(base).map((e) => ({
        path: join(base, e),
        mtime: statSync(join(base, e)).mtimeMs,
      }));
    } catch {
      continue;
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    entries.forEach((e, i) => {
      if (i >= KEEP || now - e.mtime > KEEP_DAYS * 86_400_000)
        rmSync(e.path, { recursive: true, force: true });
    });
  }
}

/**
 * Each binary's path from the cache; if any is missing, `build` runs (it returns the built
 * binaries' paths) and its output is published, unless another builder of the same keys is at
 * work: then this waits for what that one publishes.
 */
export async function cachedBuild(
  o: CacheOptions,
  build: () => Promise<Record<string, string>>,
): Promise<CacheResult> {
  const { staleMs = STALE_MS, waitMs = 60 * 60_000, pollMs = 2000 } = o;
  const hit = lookup(o);
  if (hit !== null) return { paths: hit, built: false };
  const id = createHash("sha256")
    .update(o.names.map((n) => `${n}:${keyOf(o, n)}`).join("\n"))
    .digest("hex")
    .slice(0, 24);
  mkdirSync(join(o.dir, "locks"), { recursive: true });
  const lock = join(o.dir, "locks", id);
  const t0 = Date.now();
  let said = false;
  while (!tryLock(lock)) {
    const done = lookup(o);
    if (done !== null) return { paths: done, built: false };
    if (stale(lock, staleMs)) {
      o.log(`bin cache: taking over a stale build lock (${lock})`);
      rmSync(lock, { recursive: true, force: true });
      continue;
    }
    if (Date.now() - t0 > waitMs) {
      o.log(
        `bin cache: waited ${Math.round(waitMs / 60_000)} min for another build; building here, not publishing`,
      );
      return { paths: await build(), built: true };
    }
    if (!said) {
      o.log(
        "bin cache: another checkout is building these binaries; waiting for it",
      );
      said = true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  try {
    // Published while this one was taking the lock.
    const done = lookup(o);
    if (done !== null) return { paths: done, built: false };
    const built = await build();
    const each = o.names.map((n): [string, string] => {
      const p = built[n];
      if (p === undefined)
        throw new Error(`bin cache: the build returned no path for ${n}`);
      return [n, p];
    });
    const wrong = each
      .map(([n, p]) => o.verify?.(n, p))
      .find((w) => w !== undefined && w !== null);
    if (wrong !== undefined) {
      o.log(`bin cache: not publishing: ${wrong}`);
      return { paths: built, built: true };
    }
    const paths: Record<string, string> = {};
    for (const [n, p] of each) paths[n] = publish(o, n, p);
    evict(o.dir, o.names);
    return { paths, built: true };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Put a cached binary at `to` (cargo's uplifted path): a copy renamed into place, never written through cargo's hardlink. */
export function install(from: string, to: string): void {
  mkdirSync(join(to, ".."), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  copyFileSync(from, tmp);
  renameSync(tmp, to);
}
