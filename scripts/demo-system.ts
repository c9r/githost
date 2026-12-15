// `pnpm demo:system <workdir>`: the split system, seeded, for UI review. tests/signin's mock IdP
// stands in for the instance's sign-in provider; serve:system starts with it and a fresh claim
// code; scripts/seed-system.ts claims the instance as ines (its first administrator) and seeds the
// story into <workdir>. Then it serves until stopped (TERM or Ctrl-C). Sign in as ines at the mock
// IdP's consent page; the story's other people are made by her, with no identity to sign in with.
//
// Environment: PORT (default 8787), ACCEPTANCE_TOKEN (default: fresh), GITHOST_STATE_DIR (as serve's).
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { startMockIdp } from "../tests/signin/mock-idp.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = process.argv[2];
if (work === undefined) throw new Error("usage: pnpm demo:system <workdir>");
const port = Number(process.env.PORT ?? 8787);
const base = `http://127.0.0.1:${String(port)}`;
const token = process.env.ACCEPTANCE_TOKEN ?? randomBytes(16).toString("hex");
const claim = randomBytes(16).toString("hex");
const callback = (p: string) => `${base}/signin/${p}/callback`;

const idp = await startMockIdp({
  users: {
    ines: {
      sub: "00u-ines",
      login: "ines",
      name: "Ines Duarte",
      email: "ines@orbit.test",
    },
  },
  clients: {
    github: {
      id: "gh-client",
      secret: "gh-secret",
      redirect: callback("github"),
    },
    google: {
      id: "g-client",
      secret: "g-secret",
      redirect: callback("google"),
    },
    oidc: {
      id: "demo-client",
      secret: "demo-secret",
      redirect: callback("oidc"),
    },
  },
});
// Only the OIDC provider: one button, named for the story's company.
const signIn = Object.fromEntries(
  Object.entries(idp.env()).filter(([k]) => k.startsWith("AUTH_OIDC_")),
);

const children: ChildProcess[] = [];
const stop = () => {
  for (const c of children) c.kill("SIGTERM");
  void idp.close();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

const serve = spawn(process.execPath, [join(root, "scripts/serve-system.ts")], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    ACCEPTANCE_TOKEN: token,
    ADMIN_CLAIM: claim,
    ...signIn,
    AUTH_OIDC_NAME: "Orbit SSO",
  },
  stdio: ["ignore", "pipe", "inherit"],
});
children.push(serve);
await new Promise<void>((ready, fail) => {
  serve.on("exit", (c) => fail(new Error(`serve:system exited ${String(c)}`)));
  createInterface({
    input: serve.stdout,
  }).on("line", (l) => {
    console.log(l);
    if (l.includes("ready")) ready();
  });
});

const seed = spawn(
  process.execPath,
  [join(root, "scripts/seed-system.ts"), work],
  {
    cwd: root,
    env: {
      ...process.env,
      BASE: base,
      ACCEPTANCE_TOKEN: token,
      ADMIN_CLAIM: claim,
      SEED_ADMIN: "ines",
    },
    stdio: "inherit",
  },
);
children.push(seed);
const code = await new Promise<number | null>((done) => seed.on("exit", done));
if (code !== 0) {
  stop();
  throw new Error(`seed-system exited ${String(code)}`);
}
console.log(
  `demo: ${base} is seeded (${join(work, "seed.json")}). Sign in with Orbit SSO as ines. TERM to stop.`,
);
