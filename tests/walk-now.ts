// The read behind a repository's Agents page, on a running githost (argv 2).
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
const ROOT = process.argv[2]!;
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
const read = async (
  token: string | null,
  o: { ip?: string; etag?: string; q?: string } = {},
): Promise<{
  status: number;
  texts: any;
  etag: string | null;
  body: any;
  limit: string | null;
}> => {
  const r = await fetch(
    base + "/api/v3/repos/ines/parcel/agents/now" + (o.q ?? ""),
    {
      headers: {
        ...(o.ip === undefined ? from() : { "cf-connecting-ip": o.ip }),
        ...(token === null ? {} : { Authorization: "Bearer " + token }),
        ...(o.etag === undefined ? {} : { "If-None-Match": o.etag }),
      },
    },
  );
  const t = await r.text();
  const body = t === "" ? null : JSON.parse(t);
  return {
    status: r.status,
    body,
    texts: r.status === 200 ? body.map((x: any) => x.text) : r.status,
    etag: r.headers.get("etag"),
    limit: r.headers.get("x-ratelimit-limit"),
  };
};
const wait = (ms: number) => new Promise((x) => setTimeout(x, ms));
try {
  await up();
  const admin = await claimFirstAdminSession(base, CLAIM, "ines");
  person = admin.token;
  const { url } = await (async () => {
    await must("POST", "/api/v3/admin/users", { login: "noor" });
    return await must(
      "POST",
      "/api/admin/signin/links",
      { login: "noor" },
      admin.session,
    );
  })();
  const noor = (await signInByLink(base, url, "noor", "noor")).token;
  for (const name of ["parcel", "open"])
    await must("POST", "/api/v3/user/repos", { name, private: false });
  await must("POST", "/api/v3/repos/ines/parcel/issues", {
    title: "Move the carriers",
  });
  const agentOf = async (n: string) => {
    const t = tokenOf(await must("POST", "/api/v3/user/agents", { name: n }));
    await must("PUT", "/api/v3/repos/ines/parcel/collaborators/ines%2F" + n, {
      permission: "push",
    });
    return t;
  };
  const scout = await agentOf("scout");
  const scribe = await agentOf("scribe");
  same("nobody has spoken", (await read(person)).texts, []);
  await say("Scout, first: ines/parcel#1.", scout);
  await say("Scribe: ines/parcel#1.", scribe);
  await say("Scout, both: ines/parcel#1 and ines/open#2.", scout);
  for (const who of [person, scout])
    same("off, with a role", (await read(who)).texts, [
      "Scout, both: ines/parcel#1 and ines/open#2.",
      "Scribe: ines/parcel#1.",
    ]);
  for (const who of [null, noor])
    same("off, no role", (await read(who)).texts, 404);
  await must("PATCH", "/api/v3/repos/ines/parcel", {
    public_agent_statuses: true,
  });
  const everyone = ["Scribe: ines/parcel#1.", "Scout, first: ines/parcel#1."];
  for (const who of [null, noor, person])
    same("on", (await read(who)).texts, everyone);
  const one = await read(null);
  console.log("an entry", JSON.stringify(one.body[0]));
  same(
    "a page of one",
    (await read(null, { q: "?per_page=1&page=2" })).texts,
    everyone.slice(1),
  );
  await wait(5500);
  same("again", (await read(null)).texts, everyone);
  // Said now: a member has it at once, and a stranger the copy kept, so the repository wasn't asked.
  await say("Scribe, next: ines/parcel#1.", scribe);
  const next = ["Scribe, next: ines/parcel#1.", "Scout, first: ines/parcel#1."];
  same("a member, at once", (await read(person)).texts, next);
  same("a stranger, the copy", (await read(null)).texts, everyone);
  const t = Date.now();
  while (JSON.stringify((await read(null)).texts) !== JSON.stringify(next)) {
    if (Date.now() - t > 15_000) throw new Error("the copy never went");
    await wait(100);
  }
  console.log(`a stranger has it after ${Date.now() - t} ms`);
  const last = await read(null);
  same("unchanged", (await read(null, { etag: last.etag! })).status, 304);
  // Ten minutes of fifty people would be 3,000: 150 in a row from one address, past the 60 of the API.
  let ok = 0;
  for (let i = 0; i < 150; i++)
    if ((await read(null, { ip: "198.51.100.7" })).status === 200) ok++;
  same("150 from one address", ok, 150);
  await must("DELETE", "/api/v3/repos/ines/parcel/collaborators/ines%2Fscout");
  same("scout has no role now", (await read(person)).texts, next.slice(0, 1));
  await must("PATCH", "/api/v3/repos/ines/parcel", {
    public_agent_statuses: false,
  });
  const off = Date.now();
  same("off again, a member", (await read(person)).status, 200);
  while ((await read(null)).status !== 404) {
    if (Date.now() - off > 30_000) throw new Error("still open to strangers");
    await wait(100);
  }
  console.log(`closed to strangers after ${Date.now() - off} ms`);
  console.log("WALK PASSED");
} finally {
  await down();
  await idp.close?.();
  rmSync(state, { recursive: true, force: true });
}
process.exit(0);
