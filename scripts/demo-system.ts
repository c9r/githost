// `pnpm demo:system <workdir>`: the split system, seeded, for UI review. tests/signin's mock IdP
// stands in for the instance's sign-in provider (tests/signin/claim.ts claimIdp); serve:system
// starts with it and a fresh claim code; scripts/seed-system.ts claims the instance as ines (its
// first administrator) and seeds the story into <workdir>. Then it serves until stopped (TERM or
// Ctrl-C). Sign in as ines with Orbit SSO; the story's other people are made by her, with no
// identity to sign in with. Between the seed and serving, serve stops while scripts/seed-team-clock.ts moves
// what the host recorded onto the story's days (the seed's `clock`), and starts again on the same state.
// Where <workdir> has a seed.json already (an earlier run's, on the same GITHOST_STATE_DIR), it serves that
// story again instead of seeding.
//
// Environment: PORT (default 8787), GITHOST_STATE_DIR (as serve's).
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { env } from "./env.ts";
import { claimIdp } from "../tests/signin/claim.ts";
import { takeTurn } from "./turns.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = process.argv[2];
if (work === undefined) throw new Error("usage: pnpm demo:system <workdir>");
const seedFile = join(work, "seed.json");
const port = Number(process.env.PORT ?? 8787);
const base = `http://127.0.0.1:${String(port)}`;
const claim = randomBytes(16).toString("hex");
// ines, and the people she makes (seed-system's person()), who sign in by her one-time links.
const idp = await claimIdp(base, ["ines", "rhea", "pat", "reviewer-sam"]);

// Only on the state that story is in: without it, the serve starts empty and needs a seed.
const givenState = env("GITHOST_STATE_DIR");
const again =
  existsSync(join(work, "seed.json")) &&
  givenState !== undefined &&
  existsSync(join(givenState, "keys.json"));
// The seed's times are moved with serve stopped and then served again, so the state has to outlast one serve:
// a temporary directory of this run's own when none is given, removed once the last serve has let go of it.
const state = givenState ?? mkdtempSync(join(tmpdir(), "githost-demo-"));

const children: ChildProcess[] = [];
let stopping = false;
const stop = () => {
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
  void idp.close();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

/** serve:system on `state`, resolved once it says it's ready. */
async function up(): Promise<ChildProcess> {
  const serve = spawn(
    process.execPath,
    [join(root, "scripts/serve-system.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(port),
        GITHOST_STATE_DIR: state,
        // The runner runs jobs on this machine: the demo's only workflows are its seed's own, which echo.
        GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
        ...held,
        ADMIN_CLAIM: claim,
        ...idp.env,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  children.push(serve);
  serve.on("exit", () => {
    if (stopping && givenState === undefined)
      rmSync(state, { recursive: true, force: true, maxRetries: 10 });
  });
  await new Promise<void>((ready, fail) => {
    serve.on("exit", (c) =>
      fail(new Error(`serve:system exited ${String(c)}`)),
    );
    createInterface({ input: serve.stdout }).on("line", (l) => {
      console.log(l);
      if (l.includes("ready")) ready();
    });
  });
  return serve;
}

/** Stops `serve`, resolved once it has let go of the port and the state. */
async function down(serve: ChildProcess): Promise<void> {
  children.splice(children.indexOf(serve), 1);
  const gone = once(serve, "exit");
  serve.kill("SIGTERM");
  await gone;
}

// A seeding run is one turn on this machine (scripts/turns.ts), its two serves and the seed between them,
// so the serve after the clock moves doesn't queue again. A run that only serves a saved story leaves the
// turn to serve.
const turn = again
  ? { env: {}, release: () => {} }
  : await takeTurn({
      what: "demo-system",
      say: (l) => console.log(`[demo-system] ${l}`),
    });
const held: Record<string, string> = turn.env;
let serve = await up();
if (!again) {
  await seedStory(work);
  const seeded = JSON.parse(readFileSync(seedFile, "utf8")) as {
    clock?: unknown;
  };
  // With SEED_NOW the seed notes no clock: its times are compared run to run as they are.
  if (seeded.clock !== undefined) {
    await down(serve);
    await clockStory();
    serve = await up();
  }
}
turn.release();
console.log(
  `demo: ${base} is seeded (${join(work, "seed.json")}). Sign in with Orbit SSO as ines. TERM to stop.`,
);

/** scripts/seed-team-clock.ts on the state: what the host recorded during the seed, onto the story's days. */
async function clockStory(): Promise<void> {
  const c = spawn(
    process.execPath,
    [join(root, "scripts/seed-team-clock.ts"), state, seedFile],
    { cwd: root, stdio: "inherit" },
  );
  const [code] = (await once(c, "exit")) as [number | null];
  if (code !== 0) {
    stop();
    throw new Error(`seed-team-clock exited ${String(code)}`);
  }
}

async function seedStory(into: string): Promise<void> {
  const seed = spawn(
    process.execPath,
    [join(root, "scripts/seed-system.ts"), into],
    {
      cwd: root,
      env: {
        ...process.env,
        BASE: base,
        ADMIN_CLAIM: claim,
        SEED_ADMIN: "ines",
      },
      stdio: "inherit",
    },
  );
  children.push(seed);
  const code = await new Promise<number | null>((done) =>
    seed.on("exit", done),
  );
  if (code !== 0) {
    stop();
    throw new Error(`seed-system exited ${String(code)}`);
  }
}
