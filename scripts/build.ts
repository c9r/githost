// Build the native engine and CI runner, the wire crate for wasm (staged at
// apps/gateway/build/wire.wasm), the web UI (apps/web, Astro, into apps/web/.cloudflare/output), and the MCP views
// (apps/gateway/src/mcp/views/*.html, each one self-contained page).
//
// The four are independent and run in parallel. The wasm build has its own target directory
// (<target>/wasm): cargo holds a lock on a build directory for a whole invocation, so sharing
// target/ would make it wait for the native build. Each piece is skipped when its inputs haven't
// changed: cargo decides that itself; the web UI is skipped when a hash of its inputs matches the
// stamp written beside its last output. Nothing here uses the network: cargo runs --offline
// (`pnpm install` ran `cargo fetch --locked`).
//
// `node scripts/build.ts` builds everything. `--prebuild` is `pnpm install`'s postinstall step,
// which never compiles: it copies the engine and runner from the bin cache when another checkout
// built them from these sources, and otherwise leaves everything to `pnpm build` or the first
// serve. An install happens in every fresh checkout and before every agent's run, so compiling
// there put one engine build per checkout on the machine at once, for changes that never touched
// Rust. It never fails the install. GITHOST_SKIP_PREBUILD=1 skips even the copy.
import {
  type ChildProcess,
  execFileSync,
  spawn,
  type SpawnOptions,
} from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  binCacheDir,
  cachedBuild,
  lookup,
  install,
  openCache,
  toolchainId,
} from "./bin-cache.ts";
import { buildView, VIEWS } from "../apps/gateway/src/mcp/views/build.ts";
import { fileURLToPath } from "node:url";
import { env } from "./env.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Cargo's target directory: CARGO_TARGET_DIR (relative to the checkout) if set, else <root>/target. */
export const targetDir = resolve(root, env("CARGO_TARGET_DIR") ?? "target");
const log = (s: string) => process.stderr.write(`[build] ${s}\n`);
const since = (t0: number): string =>
  `${((performance.now() - t0) / 1000).toFixed(1)}s`;

/** Build processes still running, so a caller that stops early can stop them too. */
export const running = new Set<ChildProcess>();

// Output never says "ready": serve prints that, once, when the host answers.
const say = (prefix: string, l: string) =>
  process.stderr.write(`${prefix} ${l.replace(/ready/gi, "up")}\n`);

/** Run a command, forwarding its output; `onStdout` takes stdout's lines instead, if given. */
/** run's options: spawn's, and where stdout's lines go instead of the log. */
interface RunOptions extends SpawnOptions {
  onStdout?: (line: string) => void;
}

function run(
  prefix: string,
  cmd: string,
  args: string[],
  { onStdout, ...opts }: RunOptions = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    running.add(c);
    createInterface({ input: c.stdout! }).on(
      "line",
      onStdout ?? ((l) => say(prefix, l)),
    );
    createInterface({ input: c.stderr! }).on("line", (l) => say(prefix, l));
    c.on("error", (e) => (running.delete(c), reject(e)));
    c.on("close", (code, sig) => {
      running.delete(c);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${prefix} ${cmd} ${args.join(" ")} failed (${sig ?? code})`,
          ),
        );
    });
  });
}

const cargo = (
  prefix: string,
  args: string[],
  opts?: RunOptions,
): Promise<void> =>
  run(
    prefix,
    "cargo",
    ["build", "--release", "--locked", "--offline", ...args],
    opts,
  );

/**
 * <targetDir>/release/githost-engine and <targetDir>/release/githost-runner. `onBinary(name, path)` is
 * called as soon as each binary is linked (or found up to date), while the other may still be
 * building: serve starts the engine then and doesn't wait for the runner. From the bin cache
 * (scripts/bin-cache.ts; on unless GITHOST_BIN_CACHE=off), binaries another of this user's
 * checkouts built from the same sources are copied there instead, and cargo doesn't run.
 *
 * One invocation for both, always: the engine and the runner enable different features of shared
 * dependencies (serde_json's preserve_order, for one), so building them one at a time rebuilds
 * githost-wire and relinks the other binary (about a minute each) every time the set changes.
 */
/** One line of cargo's --message-format=json: only what buildNative reads. */
interface CargoMessage {
  reason?: string | undefined;
  executable?: string | null | undefined;
  fresh?: boolean | undefined;
  target?: { name?: string | undefined } | undefined;
}

/** The native binaries, as cargo names them. */
const NATIVE = ["githost-engine", "githost-runner"];

export async function buildNative({
  onBinary,
}: { onBinary?: (name: string, path: string) => void } = {}): Promise<void> {
  const t0 = performance.now();
  // The bin cache (scripts/bin-cache.ts): binaries another checkout built from these sources.
  const cache = binCacheDir();
  if (cache.why !== undefined)
    log(`bin cache not used: ${cache.why} (the source hash doesn't cover it)`);
  if (cache.dir === undefined) return cargoNative(t0, onBinary);
  const opened = openCache(cache.dir);
  if ("why" in opened) {
    log(`bin cache not used: ${opened.why}`);
    return cargoNative(t0, onBinary);
  }
  const { paths, built } = await cachedBuild(
    {
      dir: opened.dir,
      keep: cache.keep,
      names: NATIVE,
      hash: sourceHash,
      toolchain: toolchainId(),
      log,
      verify: staleBinary,
    },
    async () => {
      const out: Record<string, string> = {};
      await cargoNative(
        t0,
        (name, path) => ((out[name] = path), onBinary?.(name, path)),
      );
      return out;
    },
  );
  if (built) return;
  // From the cache: at cargo's own paths too, where the gate and the tests look for them.
  for (const n of NATIVE) {
    const from = paths[n];
    if (from === undefined) throw new Error(`bin cache: no path for ${n}`);
    const to = join(targetDir, "release", n);
    install(from, to);
    log(`${n} from the bin cache (${since(t0)})`);
    onBinary?.(n, to);
  }
}

/**
 * `pnpm install`'s step: the engine and runner from the bin cache, at cargo's own paths, when it
 * holds this checkout's sources. Never cargo: a miss is left to `pnpm build` or the first serve,
 * which build it once for every checkout that asks (scripts/bin-cache.ts).
 */
export function prebuild(): void {
  const cache = binCacheDir();
  const opened =
    cache.dir === undefined
      ? { why: cache.why ?? "GITHOST_BIN_CACHE is off" }
      : openCache(cache.dir);
  if ("why" in opened) {
    log(
      `prebuild: bin cache not used (${opened.why}); the first build or serve compiles`,
    );
    return;
  }
  const paths = lookup({
    dir: opened.dir,
    names: NATIVE,
    hash: sourceHash,
    toolchain: toolchainId(),
  });
  if (paths === null) {
    log(
      "prebuild: no engine in the bin cache for these sources; `pnpm build` or the first serve compiles it",
    );
    return;
  }
  for (const n of NATIVE) {
    const from = paths[n];
    if (from === undefined) throw new Error(`bin cache: no path for ${n}`);
    install(from, join(targetDir, "release", n));
    log(`prebuild: ${n} from the bin cache`);
  }
}

async function cargoNative(
  t0: number,
  onBinary?: (name: string, path: string) => void,
): Promise<void> {
  const seen = new Set<string>();
  await cargo(
    "[cargo]",
    [
      "--message-format=json-render-diagnostics",
      "-p",
      "githost-engine",
      "-p",
      "githost-runner",
    ],
    {
      onStdout: (l) => {
        let m: CargoMessage;
        try {
          m = JSON.parse(l) as CargoMessage;
        } catch {
          say("[cargo]", l);
          return;
        }
        // No executable or name reads as "", which the checks below refuse.
        const name = m.target?.name ?? "";
        const executable = m.executable ?? "";
        if (
          m.reason !== "compiler-artifact" ||
          executable === "" ||
          !/^githost-(engine|runner)$/.test(name) ||
          seen.has(name)
        )
          return;
        seen.add(name);
        log(
          `${name} ${m.fresh === true ? "up to date" : "built"} (${since(t0)})`,
        );
        onBinary?.(name, executable);
      },
    },
  );
  log(`native engine + runner ${since(t0)}`);
}

/**
 * The source hash a native binary must report (`<bin> --source-hash`): `src-<24 hex>` over the
 * files it is built from, computed exactly as crates/source-hash.rs computes it in the binary's
 * build.rs. Change both together.
 */
export function sourceHash(name: string): string {
  const crate = name.replace(/^githost-/, "");
  const inputs = [
    "Cargo.toml",
    "Cargo.lock",
    ".cargo",
    "crates/source-hash.rs",
    `crates/${crate}`,
    "crates/wire",
  ];
  const files: string[] = [];
  const walk = (rel: string): void => {
    let st;
    try {
      st = lstatSync(join(root, rel));
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const e of readdirSync(join(root, rel)))
        if (e !== "target" && e !== ".DS_Store") walk(`${rel}/${e}`);
    } else if (st.isFile()) files.push(rel);
  };
  for (const i of inputs) walk(i);
  // Byte order, as Rust sorts Strings (paths here are ASCII; a plain sort would differ beyond it).
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const h = createHash("sha256");
  for (const f of files) {
    const bytes = readFileSync(join(root, f));
    h.update(`${f}\0${bytes.length}\0`);
    h.update(bytes);
  }
  return `src-${h.digest("hex").slice(0, 24)}`;
}

/**
 * Why `bin` must not be started, or null: it was built from other sources than this checkout's (a
 * stale target directory, another branch, an edit since), or reports no source hash at all
 * ("unknown": built before the check existed, or not ours). Either way it would serve, and tests
 * would pass or fail for code that isn't the code under test.
 */
export function staleBinary(name: string, bin: string): string | null {
  let got = "unknown";
  try {
    const out = execFileSync(bin, ["--source-hash"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^src-[0-9a-f]{24}$/.test(out)) got = out;
  } catch {}
  const want = sourceHash(name);
  return got === want
    ? null
    : `${name} built from other sources (${bin} is ${got}, this checkout is ${want}): rebuild (pnpm build)`;
}

/** apps/gateway/build/wire.wasm and commit.wasm, apps/git/build/wire.wasm, apps/engine/build/wire.wasm and apps/repo/build/commit.wasm. */
export async function buildWasm(): Promise<void> {
  const t0 = performance.now();
  // githost-commit beside wire: the Repo DO's server-side commits (apps/gateway/src/commitwasm.ts).
  await cargo("[wasm]", [
    "--target",
    "wasm32-unknown-unknown",
    "--target-dir",
    join(targetDir, "wasm"),
    "-p",
    "githost-wire",
    "-p",
    "githost-commit",
  ]);
  // wire.wasm goes to the git Worker too: its protocol (apps/git/src/wire/wire.ts); and to the
  // engine Worker, whose EngineService concatenates stored packs (apps/engine/src/wire.ts).
  const wasm: readonly (readonly [crate: string, file: string, app: string])[] =
    [
      ["githost_wire", "wire.wasm", "gateway"],
      ["githost_wire", "wire.wasm", "git"],
      ["githost_wire", "wire.wasm", "engine"],
      ["githost_commit", "commit.wasm", "gateway"],
      // And to repo, whose RepoDomain makes the commits now (apps/repo/src/commits/commit-wasm.ts).
      ["githost_commit", "commit.wasm", "repo"],
    ];
  for (const [crate, file, app] of wasm) {
    const built = join(
      targetDir,
      `wasm/wasm32-unknown-unknown/release/${crate}.wasm`,
    );
    const staged = join(root, `apps/${app}/build`, file);
    mkdirSync(dirname(staged), { recursive: true });
    // Copy only on change, so the staged file's mtime means something to whatever watches it.
    if (
      !existsSync(staged) ||
      !readFileSync(staged).equals(readFileSync(built))
    )
      copyFileSync(built, staged);
  }
  log(`wasm ${since(t0)}`);
}

// What the web UI's build reads: its own sources and config, the gateway sources it imports
// types from, the documentation it serves at /docs (docs/, ARCHITECTURE.md), and the lockfile
// (the versions of Astro and everything else in node_modules).
const webInputs = [
  "apps/web",
  "docs",
  "ARCHITECTURE.md",
  "apps/gateway/src",
  "pnpm-lock.yaml",
  "package.json",
  "pnpm-workspace.yaml",
];
const webSkip = new Set([
  "node_modules",
  "dist",
  ".cloudflare",
  ".astro",
  ".wrangler",
  "test",
]);
/** The web UI's Build Output (adapter 15, Vite plugin 2): its worker.config.json, bundle/ and assets/. */
export const webOutput = join(
  root,
  "apps/web/.cloudflare/output/v1/workers/default",
);
// In the output directory, which every build of apps/web empties: a build by anything else (pnpm
// selfhost's production build for an instance) leaves no stamp, so the next serve rebuilds.
const webStamp = join(webOutput, ".githost-build");

function webHash(): string {
  const h = createHash("sha256");
  h.update(`v1 node ${process.version}\n`);
  // Astro bakes PUBLIC_* and its own settings from the environment into the build.
  for (const k of Object.keys(process.env)
    .filter(
      (k) => /^(PUBLIC_|ASTRO_)/.test(k) && k !== "ASTRO_TELEMETRY_DISABLED",
    )
    .sort())
    h.update(`env ${k}=${process.env[k]}\n`);
  const walk = (p: string): void => {
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) {
      for (const e of readdirSync(p).sort())
        if (!webSkip.has(e)) walk(join(p, e));
    } else {
      h.update(`file ${relative(root, p)}\n`);
      h.update(readFileSync(p));
    }
  };
  for (const i of webInputs) walk(join(root, i));
  return h.digest("hex");
}

/** The web UI's Build Output (webOutput): the Worker and its assets. No --mode: Vite refuses
 * "local" (it is .env's .local suffix), and nothing in apps/web/cloudflare.config.ts depends on one. */
export async function buildWeb(): Promise<void> {
  const t0 = performance.now();
  const hash = webHash();
  const outputs =
    existsSync(join(webOutput, "worker.config.json")) &&
    existsSync(join(webOutput, "assets"));
  if (
    outputs &&
    existsSync(webStamp) &&
    readFileSync(webStamp, "utf8") === hash
  ) {
    log(`web build: cached (inputs unchanged)`);
    return;
  }
  rmSync(webStamp, { force: true });
  await run(
    "[astro]",
    process.execPath,
    [
      join(root, "apps/web/node_modules/astro/bin/astro.mjs"),
      "build",
      "--silent",
    ],
    {
      cwd: join(root, "apps/web"),
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
    },
  );
  writeFileSync(webStamp, hash);
  log(`web build: rebuilt (${since(t0)})`);
}

// One build at a time per checkout: two serves starting together would otherwise run Astro into
// the same dist. The lock is a directory holding the owner's pid; a dead owner's lock is taken over.
const lockDir = join(root, "node_modules/.githost-build.lock");
/** Take the checkout's build lock; resolves to the function that releases it. */
export async function lock(): Promise<() => void> {
  for (let waited = false; ;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      return () => rmSync(lockDir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let pid = 0;
      try {
        pid = Number(readFileSync(join(lockDir, "pid"), "utf8"));
      } catch {}
      let alive = false;
      try {
        if (pid > 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch (k) {
        alive = (k as NodeJS.ErrnoException).code === "EPERM";
      }
      // No pid yet: the owner is between mkdir and write; wait rather than steal.
      if (pid > 0 && !alive) rmSync(lockDir, { recursive: true, force: true });
      else {
        if (!waited) {
          log(
            `waiting for another build in this checkout (pid ${pid > 0 ? pid : "?"})`,
          );
          waited = true;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
}

/** The MCP views (apps/gateway/src/mcp/views): each bundled into one .html the gateway serves. A
 * fraction of a second, so built every time rather than stamped. */
export async function buildViews(): Promise<void> {
  const t0 = performance.now();
  for (const v of VIEWS) await buildView(v);
  log(`views built in ${since(t0)}`);
}

/** The gateway's Build Output (apps/gateway/.cloudflare/output/v1), `cf build --mode local` through
 * Wrangler's bundler (apps/gateway/wrangler.config.ts has its module rules). It bundles wire.wasm,
 * commit.wasm and the views' pages, so it runs after buildWasm and buildViews. esbuild takes a few
 * seconds, so it's built every time rather than stamped. */
export const gatewayOutput = join(
  root,
  "apps/gateway/.cloudflare/output/v1/workers/default",
);
export async function buildGateway(): Promise<void> {
  const t0 = performance.now();
  await run(
    "[gateway]",
    process.execPath,
    [
      join(root, "apps/gateway/node_modules/cf/bin/cf"),
      "build",
      "--mode",
      "local",
    ],
    {
      cwd: join(root, "apps/gateway"),
      env: {
        ...process.env,
        CF_SEND_TELEMETRY: "false",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_HIDE_BANNER: "true",
      },
    },
  );
  log(`gateway built in ${since(t0)}`);
}

/** The gateway's own inputs, then the gateway. */
export async function buildGatewayAll(): Promise<void> {
  await all([buildWasm(), buildViews()]);
  await buildGateway();
}

/** Wait for every promise; then throw the first failure, if any. */
export async function all(promises: Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(promises)).find(
    (r) => r.status === "rejected",
  );
  if (failed !== undefined) throw failed.reason;
}

/** Build everything, in parallel, under the checkout's build lock. */
export async function build(): Promise<void> {
  const t0 = performance.now();
  const unlock = await lock();
  try {
    await all([buildNative(), buildGatewayAll(), buildWeb()]);
  } finally {
    unlock();
  }
  log(`all built in ${since(t0)}`);
}

export function stopBuilds(): void {
  for (const c of running) c.kill("SIGTERM");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const atInstall = process.argv.includes("--prebuild");
  if (atInstall && process.env.GITHOST_SKIP_PREBUILD === "1") {
    log("GITHOST_SKIP_PREBUILD=1: nothing at install");
    process.exit(0);
  }
  process.on("SIGINT", () => (stopBuilds(), process.exit(130)));
  process.on("SIGTERM", () => (stopBuilds(), process.exit(143)));
  try {
    if (atInstall) prebuild();
    else await build();
  } catch (e) {
    log((e as Error).message);
    if (atInstall)
      log("prebuild failed; `pnpm build` or the first serve builds instead");
    process.exitCode = atInstall ? 0 : 1;
  }
}
