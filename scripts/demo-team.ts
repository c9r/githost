// `pnpm demo:team <workdir>`: the split system, seeded with mara's team of agents at work
// (scripts/seed-team.ts), for the agents pages. tests/signin's mock IdP stands in for sign-in;
// serve:system starts with it and a fresh claim code, seed-team claims the instance as mara and seeds
// her org, harbor. Then it serves until stopped (TERM or Ctrl-C), reporting as the team's runner
// every minute so the runner reads as up and its sessions keep their states. Sign in with Harbor SSO
// as mara. With GITHOST_STATE_DIR set and a seed.json in <workdir> from a run on that state, it
// serves that team again instead of seeding.
//
// Environment: PORT (default 8787), GITHOST_STATE_DIR (as serve's).
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { env } from "./env.ts";
import { claimIdp } from "../tests/signin/claim.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const given = process.argv[2];
if (given === undefined) throw new Error("usage: pnpm demo:team <workdir>");
const work = resolve(given);
const port = Number(process.env.PORT ?? 8787);
const base = `http://127.0.0.1:${String(port)}`;
const claim = randomBytes(16).toString("hex");
const idp = await claimIdp(base, ["mara"], "Harbor SSO");

const state = env("GITHOST_STATE_DIR");
const again =
  existsSync(join(work, "seed.json")) &&
  state !== undefined &&
  existsSync(join(state, "keys.json"));

const children: ChildProcess[] = [];
let beat: NodeJS.Timeout | undefined;
const stop = () => {
  if (beat !== undefined) clearInterval(beat);
  for (const c of children) c.kill("SIGTERM");
  void idp.close();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

const t0 = performance.now();
const serve = spawn(process.execPath, [join(root, "scripts/serve-system.ts")], {
  cwd: root,
  env: { ...process.env, PORT: String(port), ADMIN_CLAIM: claim, ...idp.env },
  stdio: ["ignore", "pipe", "inherit"],
});
children.push(serve);
await new Promise<void>((ready, fail) => {
  serve.on("exit", (c) => fail(new Error(`serve:system exited ${String(c)}`)));
  createInterface({ input: serve.stdout }).on("line", (l) => {
    console.log(l);
    if (l.includes("ready")) ready();
  });
});
const served = performance.now();

if (!again) {
  const seed = spawn(
    process.execPath,
    [join(root, "scripts/seed-team.ts"), work],
    {
      cwd: root,
      env: {
        ...process.env,
        BASE: base,
        ADMIN_CLAIM: claim,
        SEED_ADMIN: "mara",
      },
      stdio: "inherit",
    },
  );
  children.push(seed);
  const code = await new Promise<number | null>((done) =>
    seed.on("exit", done),
  );
  if (code !== 0)
    console.error(
      `demo-team: seed-team exited ${String(code)}; serving what it made`,
    );
}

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
beat = setInterval(() => void report(), 60_000);

const s = (ms: number) => `${(ms / 1000).toFixed(0)}s`;
console.log(
  `demo-team: ${base} is seeded (${join(work, "seed.json")}; served in ${s(served - t0)}, seeded in ${s(performance.now() - served)}). ` +
    `Sign in with Harbor SSO as mara: ${base}/agents. TERM to stop.`,
);
