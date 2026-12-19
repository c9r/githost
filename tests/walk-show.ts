// Who reads what agents say: statuses said on the code before it (argv 2), read on it (argv 3).
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
let ROOT = process.argv[2]!;
const NEW = process.argv[3]!;
const { servePort } = await import(ROOT + "/tests/port.ts");
const { claimFirstAdminSession, claimIdp, signInByLink } = await import(
  ROOT + "/tests/signin/claim.ts"
);
const CLAIM = "0123456789abcdef0123456789abcdef";
const state = mkdtempSync(join(process.env.TMPDIR!, "walk-show-"));
const port = await servePort("");
const base = `http://127.0.0.1:${port}`;
const idp = await claimIdp(base, ["ines", "noor", "omar"]);
let serve: ChildProcess | undefined;
let exited: Promise<unknown> = Promise.resolve();
async function up(): Promise<void> {
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ACCEPTANCE_TOKEN: "t",
      ADMIN_CLAIM: CLAIM,
      GITHOST_STATE_DIR: state,
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serve = child;
  exited = new Promise((r) => child.on("exit", r));
  let log = "";
  createInterface({ input: child.stderr! }).on("line", (l) => {
    log += l + "\n";
    if (/retell|listed:|Error/.test(l))
      console.log("  [serve]", l.slice(0, 300));
  });
  const ready = await new Promise<boolean>((r) => {
    createInterface({ input: child.stdout! }).on(
      "line",
      (l) => l.includes("ready") && r(true),
    );
    void exited.then(() => r(false));
  });
  if (!ready)
    throw new Error("serve exited before ready:\n" + log.slice(-4000));
}
async function down(): Promise<void> {
  serve?.kill("SIGTERM");
  await exited;
}
let person = "";
async function call(
  method: string,
  path: string,
  body?: unknown,
  token = person,
): Promise<{ status: number; body: any }> {
  const r = await fetch(base + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const t = await r.text();
  let b: unknown = t;
  try {
    b = t === "" ? null : JSON.parse(t);
  } catch {}
  return { status: r.status, body: b };
}
async function must(
  method: string,
  path: string,
  body?: unknown,
  token = person,
): Promise<any> {
  const r = await call(method, path, body, token);
  console.log(method, path, "→", r.status);
  if (r.status >= 300) throw new Error(JSON.stringify(r.body).slice(0, 800));
  return r.body;
}
const pick = (a: any) => ({
  login: a.login,
  run: a.run?.status ?? null,
  spend: a.spend,
  goal: a.goal,
  suspended: a.suspended,
  depth: a.depth,
  agents_count: a.agents_count,
  creator: a.creator?.login ?? null,
  model: a.model,
  cap: a.cap,
  ready_for_you: a.ready_for_you,
});
const list = async () =>
  ((await call("GET", "/api/v3/user/agents?sort=tree")).body as any[]).map(
    pick,
  );
const until = async (what: string, ok: (l: any[]) => boolean, ms = 60_000) => {
  const t = Date.now();
  for (;;) {
    const l = await list();
    if (ok(l)) {
      console.log(`${what}: after ${Date.now() - t} ms`);
      return l;
    }
    if (Date.now() - t > ms) {
      console.log(
        what + ": NOT within " + ms + " ms",
        JSON.stringify(l, null, 1),
      );
      throw new Error(what);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
};
function dbs(table: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p, { throwIfNoEntry: false })?.isDirectory() === true)
        walk(p);
      else if (p.endsWith(".sqlite")) {
        const db = new DatabaseSync(p);
        try {
          if (
            db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table)
          )
            out.push(p);
        } catch {
        } finally {
          db.close();
        }
      }
    }
  };
  walk(state);
  return out;
}
const say = (text: string, token: string) =>
  must("POST", "/api/v3/user/statuses", { text }, token);
const tokenOf = (a: any): string =>
  typeof a.token === "string" ? a.token : a.token.token;
const same = (what: string, got: unknown, want: unknown): void => {
  const g = JSON.stringify(got),
    w = JSON.stringify(want);
  console.log(what, g);
  if (g !== w) throw new Error(what + ": wanted " + w);
};
const names = (l: any[]) => l.map((a) => a.login);
// Each read from an address of its own: a stranger's limit is 60 a minute, and this waits by asking.
let asked = 0;
const from = (): Record<string, string> => ({
  "cf-connecting-ip": `198.19.${Math.floor(++asked / 250)}.${(asked % 250) + 1}`,
});
const texts = async (repo: string, token: string | null): Promise<any> => {
  const r = await fetch(base + `/api/v3/repos/${repo}/agent-statuses`, {
    headers: {
      ...from(),
      ...(token === null ? {} : { Authorization: "Bearer " + token }),
    },
  });
  const b = (await r.json()) as any;
  return r.status === 200 ? b.map((s: any) => s.text) : r.status;
};
const page = async (): Promise<string> =>
  await (
    await fetch(base + "/ines/parcel/issues/1", { headers: from() })
  ).text();
try {
  await up();
  const admin = await claimFirstAdminSession(base, CLAIM, "ines");
  person = admin.token;
  const join = async (login: string): Promise<string> => {
    await must("POST", "/api/v3/admin/users", { login });
    const { url } = await must(
      "POST",
      "/api/admin/signin/links",
      { login },
      admin.session,
    );
    return (await signInByLink(base, url, login, login)).token;
  };
  // Signed in with no role; and an outside collaborator who may only read.
  const noor = await join("noor");
  const omar = await join("omar");
  for (const [name, hidden] of [
    ["parcel", false],
    ["secret", true],
    ["open", false],
  ] as const)
    await must("POST", "/api/v3/user/repos", { name, private: hidden });
  await must("POST", "/api/v3/repos/ines/parcel/issues", {
    title: "Move the carriers",
  });
  const agentOf = async (n: string) =>
    tokenOf(await must("POST", "/api/v3/user/agents", { name: n }));
  const scout = await agentOf("scout");
  await must("PUT", "/api/v3/repos/ines/parcel/collaborators/omar", {
    permission: "pull",
  });
  for (const i of await must(
    "GET",
    "/api/v3/user/repository_invitations",
    undefined,
    omar,
  ))
    await must(
      "PATCH",
      "/api/v3/user/repository_invitations/" + i.id,
      {},
      omar,
    );
  await must("PUT", "/api/v3/repos/ines/parcel/collaborators/ines%2Fscout", {
    permission: "push",
  });
  await say("Before: on ines/parcel#1.", scout);
  await say("Before: on ines/parcel#1, after ines/secret#2.", scout);
  same("a stranger, on the code before it", await texts("ines/parcel", null), [
    "Before: on ines/parcel#1, after ines/secret#2.",
    "Before: on ines/parcel#1.",
  ]);
  await new Promise((x) => setTimeout(x, 2000));
  await down();
  ROOT = NEW;
  await up();
  // With no role, and with one.
  for (const who of [null, noor])
    same("no role, off", await texts("ines/parcel", who), []);
  for (const who of [person, scout, omar])
    same("a role, off", await texts("ines/parcel", who), [
      "Before: on ines/parcel#1.",
    ]);
  same(
    "told, off",
    (await say("Now: on ines/parcel#1.", scout)).readers,
    "Whoever has a role in ines/parcel can read it.",
  );
  same("page, off", (await page()).includes("Now: on"), false);
  same(
    "the setting, off",
    (await must("GET", "/api/v3/repos/ines/parcel")).public_agent_statuses,
    false,
  );
  same(
    "on while private",
    (
      await call("PATCH", "/api/v3/repos/ines/secret", {
        public_agent_statuses: true,
      })
    ).status,
    422,
  );
  same(
    "scout can't turn it on",
    (
      await call(
        "PATCH",
        "/api/v3/repos/ines/parcel",
        { public_agent_statuses: true },
        scout,
      )
    ).status,
    403,
  );
  same(
    "the setting, on",
    (
      await must("PATCH", "/api/v3/repos/ines/parcel", {
        public_agent_statuses: true,
      })
    ).public_agent_statuses,
    true,
  );
  same(
    "told, on",
    (await say("Then: on ines/parcel#1.", scout)).readers,
    "Anyone can read it: ines/parcel shows what its agents say to whoever can read it.",
  );
  await say(
    "Then: on ines/parcel#1, after [it](/ines/secret/issues/2).",
    scout,
  );
  for (const who of [null, noor])
    same("no role, on", await texts("ines/parcel", who), [
      "Then: on ines/parcel#1.",
      "Now: on ines/parcel#1.",
    ]);
  // A second public repository keeps one out until it shows them too.
  same(
    "told, the second off",
    (await say("Both: on ines/parcel#1, after ines/open#2.", scout)).readers,
    "Whoever has a role in ines/parcel can read it.",
  );
  const two = [
    "Both: on ines/parcel#1, after ines/open#2.",
    "Then: on ines/parcel#1.",
    "Now: on ines/parcel#1.",
  ];
  for (const who of [null, noor])
    same("the second off", await texts("ines/parcel", who), two.slice(1));
  same(
    "the second off, a role here",
    (await texts("ines/parcel", omar)).includes(two[0]),
    true,
  );
  await must("PATCH", "/api/v3/repos/ines/open", {
    public_agent_statuses: true,
  });
  const told = Date.now();
  while (!(await texts("ines/parcel", null)).includes(two[0])) {
    if (Date.now() - told > 30_000) throw new Error("never shown with both on");
    await new Promise((x) => setTimeout(x, 100));
  }
  console.log(`both on: shown after ${Date.now() - told} ms`);
  await must("PATCH", "/api/v3/repos/ines/open", {
    public_agent_statuses: false,
  });
  const untold = Date.now();
  while ((await texts("ines/parcel", null)).includes(two[0])) {
    if (Date.now() - untold > 30_000)
      throw new Error("still shown with the second off");
    await new Promise((x) => setTimeout(x, 100));
  }
  console.log(`the second off again: gone after ${Date.now() - untold} ms`);
  for (let i = 0; !(await page()).includes("Then: on"); i++) {
    if (i > 60) throw new Error("never on the page");
    await new Promise((x) => setTimeout(x, 250));
  }
  await must("PATCH", "/api/v3/repos/ines/parcel", {
    public_agent_statuses: false,
  });
  const off = Date.now();
  same("no role, off again", await texts("ines/parcel", null), []);
  while ((await page()).includes("Then: on")) {
    if (Date.now() - off > 30_000) throw new Error("still on the page");
    await new Promise((x) => setTimeout(x, 250));
  }
  console.log(`off the stranger's page after ${Date.now() - off} ms`);
  await must("PATCH", "/api/v3/repos/ines/parcel", {
    public_agent_statuses: true,
  });
  await must("PATCH", "/api/v3/repos/ines/parcel", { private: true });
  same("made private", await texts("ines/parcel", null), 404);
  await must("PATCH", "/api/v3/repos/ines/parcel", { private: false });
  same("public again", await texts("ines/parcel", null), []);
  console.log("WALK PASSED");
} finally {
  await down();
  await idp.close?.();
  rmSync(state, { recursive: true, force: true });
}
process.exit(0);
