// A cache of built native binaries (githost-engine, githost-job-runner) shared between one user's
// checkouts. On by default, in the platform's per-user cache directory (userCacheDir):
// GITHOST_BIN_CACHE=<dir> puts it elsewhere, and GITHOST_BIN_CACHE=off (or empty) turns it off.
//
// A fresh clone otherwise compiles the same engine again (about 3–4 minutes), though most commits
// don't touch the Rust sources. Only this user's own builds fill it: what cargo built here is
// published, nothing is ever downloaded, and a directory or binary owned by another user, or
// writable by group or others, is never used (trusted).
// A binary is cached under the source hash it reports (`--source-hash`, crates/source-hash.rs),
// plus the host triple and the compiler, so a checkout whose sources, target or rustc differ
// never gets it; serve checks the hash again before starting a binary (scripts/build.ts
// staleBinary). Builds with flags the hash doesn't cover (RUSTFLAGS, CARGO_PROFILE_*, …) neither
// use nor publish the cache.
//
// Layout: <dir>/<name>/<key>/<name>, key = <source hash>-<host triple>-<rustc commit, 12 hex>.
// Publishing copies to a temporary name beside it, fsyncs and renames: a reader sees the whole
// binary or none. One builder per set of keys: <dir>/locks/<id> is taken by mkdir (atomic), and
// its owner file is rewritten every HEARTBEAT_MS while the build runs. The others wait for what it
// publishes, however long the build takes, and take the lock over only when its heartbeat has
// stopped for STALE_MS or its owner has exited. A build under load can take most of an hour, so a
// lock is judged by its heartbeat, never by its age: judged by age, a second checkout would
// compile the same sources alongside a builder that was still working. Each publish evicts
// entries unused for KEEP_DAYS, and all but the newest KEEP of each binary.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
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
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";

/** Environment that changes what cargo builds without changing the source hash. */
const UNCOVERED =
  /^(RUSTFLAGS|RUSTDOCFLAGS|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_RUSTFLAGS|CARGO_BUILD_TARGET|CARGO_PROFILE_.*|CARGO_TARGET_.*_RUSTFLAGS|CARGO_TARGET_.*_LINKER)$/;
/** How often a builder rewrites its lock's owner file. */
export const HEARTBEAT_MS = 30_000;
/** A lock whose heartbeat is this old is its owner's no longer: the owner was killed or hung. */
export const STALE_MS = 5 * 60_000;
export const KEEP_DAYS = 7;
export const KEEP = 40;
/** The default directory's KEEP: a person's few branches, not a program's many agents. */
export const KEEP_DEFAULT = 4;

/** Values of GITHOST_BIN_CACHE that turn the cache off. */
const OFF = new Set(["", "off", "0", "false"]);

/**
 * The platform's per-user cache directory: $XDG_CACHE_HOME when it is an absolute path, else
 * ~/Library/Caches (macOS), %LOCALAPPDATA% (Windows) or ~/.cache.
 */
export function userCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const xdg = env.XDG_CACHE_HOME ?? "";
  if (isAbsolute(xdg)) return xdg;
  if (platform === "darwin") return join(home, "Library", "Caches");
  if (platform === "win32")
    return env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  return join(home, ".cache");
}

/** Where the cache is, and how many entries of each binary it keeps; dir undefined: off. */
export interface BinCache {
  dir: string | undefined;
  keep: number;
  /** Why it is off for this build, when a flag turns it off. */
  why?: string | undefined;
}

/**
 * The cache: GITHOST_BIN_CACHE's directory, else the per-user default; off when it says so, or
 * beside a flag the source hash doesn't cover.
 */
export function binCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home?: string,
): BinCache {
  const set = env.GITHOST_BIN_CACHE;
  if (set !== undefined && OFF.has(set.trim().toLowerCase()))
    return { dir: undefined, keep: 0 };
  const flag = Object.keys(env).find(
    (k) => UNCOVERED.test(k) && (env[k] ?? "") !== "",
  );
  if (flag !== undefined)
    return { dir: undefined, keep: 0, why: `${flag} is set` };
  return set !== undefined
    ? { dir: set, keep: KEEP }
    : {
        dir: join(userCacheDir(env, platform, home), "githost", "bin"),
        keep: KEEP_DEFAULT,
      };
}

/**
 * Why `path` must not be used for the cache, or undefined: owned by another user, or writable by
 * group or others (then someone else could plant a binary this user's checkouts would run).
 * Without POSIX ownership (Windows), the per-user directory's own ACLs stand in.
 */
export function untrusted(path: string): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return `${path} is a symbolic link`;
  if (st.uid !== uid) return `${path} is owned by uid ${st.uid}, not ${uid}`;
  if ((st.mode & 0o022) !== 0)
    return `${path} is writable by group or others (mode ${(st.mode & 0o777).toString(8)})`;
  return undefined;
}

/**
 * Make the cache directory (private to this user when new) and check it: its path, or why it
 * can't be used (it can't be made, or isn't this user's alone).
 */
export function openCache(dir: string): { dir: string } | { why: string } {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const why = untrusted(dir);
    return why === undefined ? { dir } : { why };
  } catch (e) {
    return { why: `${dir}: ${e instanceof Error ? e.message : String(e)}` };
  }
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
  /** How long a lock's heartbeat may be silent before it is taken over (STALE_MS). */
  staleMs?: number;
  /** How often this builder's heartbeat rewrites its lock (HEARTBEAT_MS). */
  heartbeatMs?: number;
  pollMs?: number;
  /** How many entries of each binary to keep (KEEP by default). */
  keep?: number;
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

/** What names a cache entry: the source hash and the toolchain. */
type Keyed = Pick<CacheOptions, "dir" | "hash" | "toolchain">;
const keyOf = (o: Keyed, name: string): string =>
  `${o.hash(name)}-${o.toolchain}`;
const entry = (o: Keyed, name: string): string =>
  join(o.dir, name, keyOf(o, name));

/** Every binary's cached path, touched (for eviction), or null if any is missing. */
export function lookup(
  o: Pick<CacheOptions, "dir" | "names" | "hash" | "toolchain">,
): Record<string, string> | null {
  const paths: Record<string, string> = {};
  for (const n of o.names) {
    const p = join(entry(o, n), n);
    // A binary this user didn't put there (or that others could rewrite) is a miss: rebuilt and replaced.
    if (!existsSync(p) || untrusted(p) !== undefined) return null;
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

/** Whether a lock's owner is gone: its heartbeat stopped, or its process exited (on this host). */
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

/** Write this process as the lock's owner, as of now: taking it, and each heartbeat. */
function own(lock: string): void {
  const owner = join(lock, "owner");
  const tmp = `${owner}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      at: Date.now(),
    } satisfies Owner),
  );
  // Renamed into place, so a waiter never reads a half-written owner and judges it by the directory's age.
  renameSync(tmp, owner);
}

/** Take the lock for this set of keys: true if taken, false if someone else holds it. */
function tryLock(lock: string): boolean {
  try {
    mkdirSync(lock);
  } catch {
    return false;
  }
  own(lock);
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
export function evict(
  dir: string,
  names: string[],
  now = Date.now(),
  keep = KEEP,
): void {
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
      if (i >= keep || now - e.mtime > KEEP_DAYS * 86_400_000)
        rmSync(e.path, { recursive: true, force: true });
    });
  }
}

/**
 * Each binary's path from the cache; if any is missing, `build` runs (it returns the built
 * binaries' paths) and its output is published, unless another builder of the same keys is at
 * work: then this waits for what that one publishes, for as long as its heartbeat lasts.
 */
export async function cachedBuild(
  o: CacheOptions,
  build: () => Promise<Record<string, string>>,
): Promise<CacheResult> {
  const { staleMs = STALE_MS, heartbeatMs = HEARTBEAT_MS, pollMs = 2000 } = o;
  const hit = lookup(o);
  if (hit !== null) return { paths: hit, built: false };
  const id = createHash("sha256")
    .update(o.names.map((n) => `${n}:${keyOf(o, n)}`).join("\n"))
    .digest("hex")
    .slice(0, 24);
  mkdirSync(join(o.dir, "locks"), { recursive: true });
  const lock = join(o.dir, "locks", id);
  let said = false;
  while (!tryLock(lock)) {
    const done = lookup(o);
    if (done !== null) return { paths: done, built: false };
    if (stale(lock, staleMs)) {
      o.log(`bin cache: taking over a stale build lock (${lock})`);
      rmSync(lock, { recursive: true, force: true });
      continue;
    }
    if (!said) {
      o.log(
        "bin cache: another checkout is building these binaries; waiting for it",
      );
      said = true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const beat = setInterval(() => {
    try {
      own(lock);
    } catch {}
  }, heartbeatMs);
  beat.unref();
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
    evict(o.dir, o.names, Date.now(), o.keep ?? KEEP);
    return { paths, built: true };
  } finally {
    clearInterval(beat);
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
