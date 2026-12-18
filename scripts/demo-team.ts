// `pnpm demo:team <workdir>`: the split system, seeded with mara's team of agents at work
// (scripts/seed-team.ts), for the agents pages. tests/signin's mock IdP stands in for sign-in;
// serve:system starts with it and a fresh claim code, seed-team claims the instance as mara and seeds
// her org, harbor. Then serve stops, scripts/seed-team-clock.ts moves what the host recorded onto the
// story's day (the system has no dev clock), and serve starts again on the same state. It serves until
// stopped (TERM or Ctrl-C), reporting as the team's runner every minute so the runner reads as up and
// its sessions keep their states. Sign in with Harbor SSO as mara.
//
// The instance's state is <workdir>/state (or GITHOST_STATE_DIR). Run again on a workdir that has a
// seed.json and its state, it serves that team again instead of seeding; SEED_AGAIN=1 seeds afresh.
//
// Environment: PORT (default 8787), GITHOST_STATE_DIR, SEED_AGAIN.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { env } from "./env.ts";
import { claimIdp } from "../tests/signin/claim.ts";
import { takeTurn } from "./turns.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const given = process.argv[2];
if (given === undefined) throw new Error("usage: pnpm demo:team <workdir>");
const work = resolve(given);
const port = Number(process.env.PORT ?? 8787);
const base = `http://127.0.0.1:${String(port)}`;
const claim = randomBytes(16).toString("hex");
const idp = await claimIdp(base, ["mara"], "Harbor SSO");
const state = resolve(env("GITHOST_STATE_DIR") ?? join(work, "state"));
const again =
  process.env.SEED_AGAIN !== "1" &&
  existsSync(join(work, "seed.json")) &&
  existsSync(join(state, "keys.json"));
if (!again) rmSync(state, { recursive: true, force: true });

let serve: ChildProcess | undefined;
let seed: ChildProcess | undefined;
let beat: NodeJS.Timeout | undefined;
const stop = () => {
  if (beat !== undefined) clearInterval(beat);
  seed?.kill("SIGTERM");
  serve?.kill("SIGTERM");
  void idp.close();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

/** serve:system on `state`, resolved once it says it's ready. */
async function up(): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [join(root, "scripts/serve-system.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        ...held,
        PORT: String(port),
        GITHOST_STATE_DIR: state,
        ADMIN_CLAIM: claim,
        ...idp.env,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  await new Promise<void>((ready, fail) => {
    child.on("exit", (c) =>
      fail(new Error(`serve:system exited ${String(c)}`)),
    );
    createInterface({ input: child.stdout }).on("line", (l) => {
      console.log(l);
      if (l.includes("ready")) ready();
    });
  });
  return child;
}
const down = async (child: ChildProcess) => {
  const gone = new Promise((done) => child.on("exit", done));
  child.kill("SIGTERM");
  await gone;
};
const run = async (
  script: string,
  args: string[],
  extra: Record<string, string> = {},
) => {
  seed = spawn(process.execPath, [join(root, script), ...args], {
    cwd: root,
    env: { ...process.env, ...extra },
    stdio: "inherit",
  });
  const code = await new Promise<number | null>((done) =>
    seed!.on("exit", done),
  );
  if (code !== 0) console.error(`demo-team: ${script} exited ${String(code)}`);
  return code;
};

// A seeding run is one turn on this machine (scripts/turns.ts): its two serves and the seed between them
// run inside it, so the restart after the clock moves doesn't queue again. A run that only serves a saved
// team leaves the turn to serve, which gives it back once it's ready.
const turn = again
  ? { env: {}, release: () => {} }
  : await takeTurn({
      what: "demo-team",
      say: (l) => console.log(`[demo-team] ${l}`),
    });
const held: Record<string, string> = turn.env;
const t0 = performance.now();
serve = await up();
const served = performance.now();
if (!again) {
  await run("scripts/seed-team.ts", [work], {
    BASE: base,
    ADMIN_CLAIM: claim,
    SEED_ADMIN: "mara",
  });
  await down(serve);
  await run("scripts/seed-team-clock.ts", [state, join(work, "seed.json")]);
  serve = await up();
}
turn.release();

// The runner reports what it holds, as githostd does every few minutes.
const seeded = JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as {
  runner?: { token: string };
  live?: { session: string; agent: string; state: string }[];
};
const report = async () => {
  if (seeded.runner === undefined) return;
  await fetch(`${base}/api/runner/report`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seeded.runner.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      sessions: seeded.live ?? [],
      folders: (seeded.live ?? []).map((l) => ({
        agent: l.agent,
        bytes: 60_000_000,
      })),
      disk_free: 182_400_000_000,
      budgets: true,
    }),
  }).then(
    (r) => r.body?.cancel(),
    () => undefined,
  );
};
await report();
beat = setInterval(() => void report(), 60_000);

const s = (ms: number) => `${(ms / 1000).toFixed(0)}s`;
console.log(
  `demo-team: ${base} is seeded (${join(work, "seed.json")}, state in ${state}; first serve ${s(served - t0)}, ` +
    `then ${s(performance.now() - served)} more). Sign in with Harbor SSO as mara: ${base}/agents. TERM to stop.`,
);
