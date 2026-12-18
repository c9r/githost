// `pnpm demo:system <workdir>`: the split system, seeded, for UI review. tests/signin's mock IdP
// stands in for the instance's sign-in provider (tests/signin/claim.ts claimIdp); serve:system
// starts with it and a fresh claim code; scripts/seed-system.ts claims the instance as ines (its
// first administrator) and seeds the story into <workdir>. Then it serves until stopped (TERM or
// Ctrl-C). Sign in as ines with Orbit SSO; the story's other people are made by her, with no
// identity to sign in with. Where <workdir> has a seed.json already (an earlier run's, on the same
// GITHOST_STATE_DIR), it serves that story again instead of seeding.
//
// With --empty it seeds nothing: it claims the instance as ines and writes their token to
// <workdir>/admin-token, to restore a backup onto (docs/selfhost/backup.md). Needs a fresh state.
//
// Environment: PORT (default 8787), GITHOST_STATE_DIR (as serve's).
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { env } from "./env.ts";
import { claimFirstAdmin, claimIdp } from "../tests/signin/claim.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = process.argv[2];
if (work === undefined)
  throw new Error("usage: pnpm demo:system <workdir> [--empty]");
const empty = process.argv.includes("--empty", 3);
const port = Number(process.env.PORT ?? 8787);
const base = `http://127.0.0.1:${String(port)}`;
const claim = randomBytes(16).toString("hex");
// ines, and the people she makes (seed-system's person()), who sign in by her one-time links.
const idp = await claimIdp(base, ["ines", "rhea", "pat", "reviewer-sam"]);

// Only on the state that story is in: without it, the serve starts empty and needs a seed.
const state = env("GITHOST_STATE_DIR");
const again =
  existsSync(join(work, "seed.json")) &&
  state !== undefined &&
  existsSync(join(state, "keys.json"));

const children: ChildProcess[] = [];
const stop = () => {
  for (const c of children) c.kill("SIGTERM");
  void idp.close();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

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

if (empty) {
  const token = await claimFirstAdmin(base, claim, "ines");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "admin-token"), token, { mode: 0o600 });
  console.log(
    `demo: ${base} is empty, and ready to restore onto: ines's token is in ${join(work, "admin-token")}. TERM to stop.`,
  );
} else {
  if (!again) await seedStory(work);
  console.log(
    `demo: ${base} is seeded (${join(work, "seed.json")}). Sign in with Orbit SSO as ines. TERM to stop.`,
  );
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
