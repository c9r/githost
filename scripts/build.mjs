// Build the native engine and CI runner, the wire crate for wasm (staged at
// apps/gateway/build/wire.wasm), and the web UI (apps/web, Astro, into apps/web/dist).
//
// The three are independent and run in parallel. The wasm build has its own target directory
// (<target>/wasm): cargo holds a lock on a build directory for a whole invocation, so sharing
// target/ would make it wait for the native build. Each piece is skipped when its inputs haven't
// changed: cargo decides that itself; the web UI is skipped when a hash of its inputs matches the
// stamp written beside its last output. Nothing here uses the network: cargo runs --offline
// (`pnpm install` ran `cargo fetch --locked`).
//
// `node scripts/build.mjs` builds everything; `--prebuild` is `pnpm install`'s postinstall step,
// which builds ahead of the first serve and never fails the install (serve builds again and
// reports any error). GITHOST_SKIP_PREBUILD=1 skips the prebuild.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Cargo's target directory: CARGO_TARGET_DIR (relative to the checkout) if set, else <root>/target. */
export const targetDir = resolve(root, process.env.CARGO_TARGET_DIR || "target");
const log = (s) => process.stderr.write(`[build] ${s}\n`);
const since = (t0) => `${((performance.now() - t0) / 1000).toFixed(1)}s`;

/** Build processes still running, so a caller that stops early can stop them too. */
export const running = new Set();

// Output never says "ready": serve prints that, once, when the host answers.
const say = (prefix, l) => process.stderr.write(`${prefix} ${l.replace(/ready/gi, "up")}\n`);

/** Run a command, forwarding its output; `onStdout` takes stdout's lines instead, if given. */
function run(prefix, cmd, args, { onStdout, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], ...opts });
    running.add(c);
    createInterface({ input: c.stdout }).on("line", onStdout ?? ((l) => say(prefix, l)));
    createInterface({ input: c.stderr }).on("line", (l) => say(prefix, l));
    c.on("error", (e) => (running.delete(c), reject(e)));
    c.on("close", (code, sig) => {
      running.delete(c);
      code === 0 ? resolve() : reject(new Error(`${prefix} ${cmd} ${args.join(" ")} failed (${sig ?? code})`));
    });
  });
}

const cargo = (prefix, args, opts) => run(prefix, "cargo", ["build", "--release", "--locked", "--offline", ...args], opts);

/**
 * <targetDir>/release/githost-engine and <targetDir>/release/githost-runner. `onBinary(name, path)` is
 * called as soon as each binary is linked (or found up to date), while the other may still be
 * building: serve starts the engine then and doesn't wait for the runner.
 *
 * One invocation for both, always: the engine and the runner enable different features of shared
 * dependencies (serde_json's preserve_order, for one), so building them one at a time rebuilds
 * githost-wire and relinks the other binary (about a minute each) every time the set changes.
 */
export async function buildNative({ onBinary } = {}) {
  const t0 = performance.now();
  const seen = new Set();
  await cargo("[cargo]", ["--message-format=json-render-diagnostics", "-p", "githost-engine", "-p", "githost-runner"], {
    onStdout: (l) => {
      let m;
      try {
        m = JSON.parse(l);
      } catch {
        return say("[cargo]", l);
      }
      const name = m.target?.name;
      if (m.reason !== "compiler-artifact" || !m.executable || !/^githost-(engine|runner)$/.test(name) || seen.has(name)) return;
      seen.add(name);
      log(`${name} ${m.fresh ? "up to date" : "built"} (${since(t0)})`);
      onBinary?.(name, m.executable);
    },
  });
  log(`native engine + runner ${since(t0)}`);
}

/** apps/gateway/build/wire.wasm. */
export async function buildWasm() {
  const t0 = performance.now();
  await cargo("[wasm]", ["--target", "wasm32-unknown-unknown", "--target-dir", join(targetDir, "wasm"), "-p", "githost-wire"]);
  const built = join(targetDir, "wasm/wasm32-unknown-unknown/release/githost_wire.wasm");
  const staged = join(root, "apps/gateway/build/wire.wasm");
  mkdirSync(dirname(staged), { recursive: true });
  // Copy only on change, so the staged file's mtime means something to whatever watches it.
  if (!existsSync(staged) || !readFileSync(staged).equals(readFileSync(built))) copyFileSync(built, staged);
  log(`wasm ${since(t0)}`);
}

// What the web UI's build reads: its own sources and config, the gateway sources it imports
// types from, and the lockfile (the versions of Astro and everything else in node_modules).
const webInputs = ["apps/web", "apps/gateway/src", "pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml"];
const webSkip = new Set(["node_modules", "dist", ".astro", ".wrangler", "test"]);
const webStamp = join(root, "apps/web/dist/.githost-build");

function webHash() {
  const h = createHash("sha256");
  h.update(`v1 node ${process.version}\n`);
  // Astro bakes PUBLIC_* and its own settings from the environment into the build.
  for (const k of Object.keys(process.env).filter((k) => /^(PUBLIC_|ASTRO_)/.test(k) && k !== "ASTRO_TELEMETRY_DISABLED").sort())
    h.update(`env ${k}=${process.env[k]}\n`);
  const walk = (p) => {
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) {
      for (const e of readdirSync(p).sort()) if (!webSkip.has(e)) walk(join(p, e));
    } else {
      h.update(`file ${relative(root, p)}\n`);
      h.update(readFileSync(p));
    }
  };
  for (const i of webInputs) walk(join(root, i));
  return h.digest("hex");
}

/** apps/web/dist (the web UI Worker, dist/server/wrangler.json, and its assets). */
export async function buildWeb() {
  const t0 = performance.now();
  const hash = webHash();
  const outputs = existsSync(join(root, "apps/web/dist/server/wrangler.json")) && existsSync(join(root, "apps/web/dist/client"));
  if (outputs && existsSync(webStamp) && readFileSync(webStamp, "utf8") === hash) {
    log(`web build: cached (inputs unchanged)`);
    return;
  }
  rmSync(webStamp, { force: true });
  await run("[astro]", process.execPath, [join(root, "apps/web/node_modules/astro/bin/astro.mjs"), "build", "--silent"], {
    cwd: join(root, "apps/web"),
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
  });
  writeFileSync(webStamp, hash);
  log(`web build: rebuilt (${since(t0)})`);
}

// One build at a time per checkout: two serves starting together would otherwise run Astro into
// the same dist. The lock is a directory holding the owner's pid; a dead owner's lock is taken over.
const lockDir = join(root, "node_modules/.githost-build.lock");
/** Take the checkout's build lock; resolves to the function that releases it. */
export async function lock() {
  for (let waited = false; ; ) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      return () => rmSync(lockDir, { recursive: true, force: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let pid = 0;
      try {
        pid = Number(readFileSync(join(lockDir, "pid"), "utf8"));
      } catch {}
      let alive = false;
      try {
        if (pid) process.kill(pid, 0), (alive = true);
      } catch (k) {
        alive = k.code === "EPERM";
      }
      // No pid yet: the owner is between mkdir and write; wait rather than steal.
      if (pid && !alive) rmSync(lockDir, { recursive: true, force: true });
      else {
        if (!waited) log(`waiting for another build in this checkout (pid ${pid || "?"})`), (waited = true);
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
}

/** Wait for every promise; then throw the first failure, if any. */
export async function all(promises) {
  const failed = (await Promise.allSettled(promises)).find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

/** Build everything, in parallel, under the checkout's build lock. */
export async function build() {
  const t0 = performance.now();
  const unlock = await lock();
  try {
    await all([buildNative(), buildWasm(), buildWeb()]);
  } finally {
    unlock();
  }
  log(`all built in ${since(t0)}`);
}

export function stopBuilds() {
  for (const c of running) c.kill("SIGTERM");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const prebuild = process.argv.includes("--prebuild");
  if (prebuild && process.env.GITHOST_SKIP_PREBUILD === "1") {
    log("GITHOST_SKIP_PREBUILD=1: not building at install");
    process.exit(0);
  }
  process.on("SIGINT", () => (stopBuilds(), process.exit(130)));
  process.on("SIGTERM", () => (stopBuilds(), process.exit(143)));
  try {
    await build();
  } catch (e) {
    log(e.message);
    if (prebuild) log("prebuild failed; `pnpm acceptance:serve` will build again and report it");
    process.exitCode = prebuild ? 0 : 1;
  }
}
