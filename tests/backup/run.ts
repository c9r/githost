#!/usr/bin/env node
// The backup test (docs/selfhost/backup.md): scripts/backup.ts end to end, on one githost version.
// An export restores on the version that wrote it or a later one. This is the round trip on one
// version, which proves it whole; an older version's export is apps/repo/test/export.test.ts's.
//
//   node tests/backup/run.ts            (the gate runs it; GITHOST_PREBUILT is honored)
//
// 1. This code is served with a fresh state and seeded through its own API and git (seed.ts): a
//    little of everything githost stores, a real workflow run included. The seed waits for CI to
//    settle (settled.ts), so nothing moves under the export.
// 2. round-trip.ts: the seeded repository `upa` is exported with scripts/backup.ts, its files
//    verified, and restored into a new repository on the same instance; the whole instance is backed
//    up (accounts too) and restored onto a second, empty one. Each copy is read as the original was
//    (snapshot.ts) and compared, and so are the accounts.
import { keysIn } from "../../config/keys.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { PEOPLE, seed } from "./seed.ts";
import { told } from "../../scripts/backup.ts";
import { humanKinds, snapshot } from "./snapshot.ts";
import { exportRestoreCheck } from "./round-trip.ts";
import { unsettledCi } from "./settled.ts";
import { addStray } from "./stray.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const work = mkdtempSync(join(tmpdir(), "githost-backup-"));
const TOKEN = randomBytes(16).toString("hex");
/** The login each instance's first administrator claims (docs/selfhost/signin.md). */
const ROOT = "root";
/** How long the seed waits for CI to settle: a pending dispatch backs off up to 5 min between tries. */
const SETTLE_MS = 600_000;
const log = (s: string): void => {
  process.stderr.write(`[backup] ${s}\n`);
};
const since = (t0: number): string =>
  `${((performance.now() - t0) / 1000).toFixed(1)}s`;
const serves = new Set<ChildProcess>();

function killGroup(c: ChildProcess, sig: NodeJS.Signals): void {
  if (c.pid === undefined) return;
  try {
    process.kill(-c.pid, sig);
  } catch {
    // gone already
  }
}

/** A served instance: where, its first administrator's token, and how to stop it. */
interface Served {
  readonly base: string;
  readonly admin: string;
  /** The administrator's signed-in session. */
  readonly adminSession: string;
  /** Its ACCEPTANCE_TOKEN, for /acceptance/*. */
  readonly acceptance: string;
  readonly stop: () => Promise<void>;
}

/**
 * Serve this code on `state` and claim it: once it prints "ready", ROOT signs in through a mock
 * IdP with the setup's claim code and takes a full token, as an operator does.
 */
async function serve(state: string, label: string): Promise<Served> {
  const port = await servePort();
  const base = `http://127.0.0.1:${String(port)}`;
  const code = randomBytes(32).toString("base64url");
  const idp = await claimIdp(base, [ROOT, ...PEOPLE]);
  const logPath = join(work, `serve-${label}.log`);
  const child = spawn(
    process.execPath,
    [join(root, "scripts/serve-system.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: TOKEN,
        GITHOST_STATE_DIR: state,
        ADMIN_CLAIM: code,
        ...idp.env,
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serves.add(child);
  const t0 = performance.now();
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(() => {
      fail(new Error(`${label}: no "ready" in 15 min (log ${logPath})`));
    }, 15 * 60_000);
    for (const s of [child.stdout, child.stderr])
      createInterface({ input: s }).on("line", (l) => {
        appendFileSync(logPath, l + "\n");
        if (s === child.stdout && l.includes("ready")) {
          clearTimeout(timer);
          ok();
        }
      });
    child.on("exit", (code, sig) => {
      clearTimeout(timer);
      fail(
        new Error(
          `${label}: serve exited (${String(sig ?? code)}) before ready; log ${logPath}`,
        ),
      );
    });
  });
  log(`${label}: serving on ${String(port)} after ${since(t0)}`);
  const { token: admin, session: adminSession } = await claimFirstAdminSession(
    base,
    code,
    ROOT,
  );
  const stop = (): Promise<void> =>
    new Promise<void>((done) => {
      void idp.close();
      serves.delete(child);
      if (child.exitCode !== null || child.signalCode !== null) {
        done();
        return;
      }
      child.removeAllListeners("exit");
      const t = setTimeout(() => {
        killGroup(child, "SIGKILL");
        done();
      }, 30_000);
      child.once("exit", () => {
        clearTimeout(t);
        done();
      });
      killGroup(child, "SIGTERM");
    });
  return { base, admin, adminSession, acceptance: TOKEN, stop };
}

const failures: string[] = [];
function check(what: string, diffs: string[]): void {
  if (diffs.length > 0) {
    failures.push(
      `${what}:\n  ${diffs.slice(0, 40).join("\n  ")}${diffs.length > 40 ? `\n  … and ${String(diffs.length - 40)} more` : ""}`,
    );
    log(`FAIL ${what} (${String(diffs.length)})`);
  } else log(`ok   ${what}`);
}

async function main(): Promise<void> {
  const t0 = performance.now();
  const state = join(work, "state");
  mkdirSync(state, { recursive: true });
  const host = await serve(state, "seeded");
  try {
    const manifest = await seed({
      base: host.base,
      admin: host.admin,
      adminSession: host.adminSession,
      acceptance: TOKEN,
      work: join(work, "git"),
    });
    if (manifest.incomplete !== undefined)
      throw new Error(
        `the seed didn't finish its workflow run (${manifest.incomplete}); run again when the machine is less loaded`,
      );
    const tw = Date.now();
    let left = unsettledCi(state);
    while (left.length > 0 && Date.now() - tw < SETTLE_MS) {
      await new Promise((r) => setTimeout(r, 1000));
      left = unsettledCi(state);
    }
    if (left.length > 0)
      throw new Error(
        `CI didn't settle within ${String(SETTLE_MS / 1000)} s (${left.join("; ")})`,
      );
    log(`seeded, CI settled after ${String(Date.now() - tw)} ms`);
    check(
      'no kind this code serves says "human" (users-and-agents: a person is "user")',
      humanKinds(
        await snapshot({
          base: host.base,
          admin: host.admin,
          manifest,
          work: join(work, "snap"),
        }),
      ).map((p) => `${p}: still "human"`),
    );
    log(
      `a table githost doesn't know put in ${String(addStray(state))} repositories`,
    );
    const empty = join(work, "empty-state");
    mkdirSync(empty, { recursive: true });
    check(
      "an export restores whole, here and on another instance",
      await exportRestoreCheck({
        base: host.base,
        admin: host.admin,
        engineKeys: keysIn(join(state, "keys.json")).service.engine ?? "",
        manifest,
        work: join(work, "export"),
        serveEmpty: async () => ({
          ...(await serve(empty, "empty")),
          engineKeys: keysIn(join(empty, "keys.json")).service.engine ?? "",
        }),
      }),
    );
  } finally {
    await host.stop();
  }
  log(`done in ${since(t0)}`);
}

async function cleanup(): Promise<void> {
  await Promise.all(
    [...serves].map(
      (c) =>
        new Promise<void>((done) => {
          c.once("exit", () => {
            done();
          });
          killGroup(c, "SIGTERM");
          setTimeout(done, 30_000);
        }),
    ),
  );
}
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(sig, () => {
    log(`${sig}: stopping`);
    void cleanup().then(() => process.exit(130));
  });

try {
  await main();
} catch (e) {
  failures.push(
    `error: ${told(e)}${e instanceof Error && e.stack !== undefined ? `\n${e.stack}` : ""}`,
  );
}
await cleanup();
if (failures.length > 0) {
  console.log(`backup: FAIL (logs in ${work})\n\n${failures.join("\n\n")}`);
  process.exit(1);
}
rmSync(work, { recursive: true, force: true });
console.log("backup: ok");
